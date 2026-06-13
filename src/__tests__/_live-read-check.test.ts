/**
 * 轻量真机读路径校验 harness（手动 · 下划线前缀 = 不参与常规回归断言流）。
 * ---------------------------------------------------------------------------
 * 用途
 *   绕过「无 cargo / 无 Tauri / 无 keychain」的真机验收堵点，直接用现有 node/vitest
 *   工具链对**真实 deploy-newapi 实例**验证 newapi-client 的读归一化（HP-2 核心 5 项
 *   impl-time 映射：余额字段名/单位、Key 列表形态与 masked、今日消耗双源、窗口参数
 *   start/end·秒vs毫秒、桶字段名）是否正确。复用真实 `loadToolReadSnapshot`，零重写归一化。
 *
 *   普通 `npm test`（不设 LIVE_QA）下整组 `describe.skip`——不打网络、不报错、不破回归。
 *   仅当 `LIVE_QA=1` 且 DNAPI_BASE_URL/DNAPI_USER_ID/DNAPI_TOKEN 三者齐备时才真跑，
 *   打印一份**人类可读报告**供肉眼比对，并做轻量 assert（不抛 / balance 是 number|null /
 *   keys 是数组）。真机数据不写死期望值——以肉眼对账为主。
 *
 * 运行命令
 *   PowerShell（Windows，优先）:
 *     $env:LIVE_QA="1"; `
 *     $env:DNAPI_BASE_URL="https://your-deploy-newapi.example.com"; `
 *     $env:DNAPI_USER_ID="1"; `
 *     $env:DNAPI_TOKEN="sk-...your-admin-access-token..."; `
 *     npm test -- _live-read-check
 *     # 跑完清掉敏感环境变量（仅当前进程内有效，本就不落盘）:
 *     Remove-Item Env:DNAPI_TOKEN, Env:LIVE_QA
 *
 *   bash:
 *     LIVE_QA=1 \
 *     DNAPI_BASE_URL="https://your-deploy-newapi.example.com" \
 *     DNAPI_USER_ID="1" \
 *     DNAPI_TOKEN="sk-...your-admin-access-token..." \
 *     npm test -- _live-read-check
 *
 * 安全说明（必须遵守 · 铁律）
 *   - DNAPI_TOKEN 仅经 env **瞬时**读取，用于注入一个 resolver → 进 `loadToolReadSnapshot`
 *     入口内一次解析 → 仅作 Authorization 头的局部明文 → 用毕即弃。**不落盘、不打印**。
 *   - **绝不 console.log**：token 明文、`/api/token/` 原始响应（含完整 Key 明文）、
 *     `/api/user/self` 整对象（可能含 access_token 字段）。
 *   - Key 一律走归一化后的 **masked** 形态打印；完整 Key / token 明文零出现在输出。
 *   - 诊断段只打**安全字段**：余额/消耗的数值、桶字段名清单、masked key、状态枚举。
 *     data/self·log/self/stat 不含凭据，故其桶级数值（quota/token_used 合计 + 单样本桶数值）
 *     与字段名清单可安全打印，用于定位窗口参数·单位·字段名问题。
 */

import { describe, expect, it } from "vitest";
import {
  loadToolReadSnapshot,
  type ReadSnapshotInput,
} from "../lib/deployNewApiSnapshot";
import {
  DeployNewApiClient,
  type TimeWindowSeconds,
} from "../lib/deployNewApiClient";
import { quotaUnitsToUsd } from "../lib/quota";
import type { SecretResolver } from "../lib/configAdapters";

// ── env 门控 ────────────────────────────────────────────────────────────────
const LIVE = process.env.LIVE_QA === "1";

// 占位 ref：真机走注入 resolver 绕过 keychain，ref 本身只是入口透传的标识串。
const ACCESS_TOKEN_REF = "live-qa:env/DNAPI_TOKEN";

/** 今日窗口（Unix 秒）：当天 00:00 → 现在。秒级以匹配 new-api 源约定 start_timestamp/end_timestamp。 */
const todayWindowSeconds = (): { start: number; end: number } => {
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  return {
    start: Math.floor(startOfDay.getTime() / 1000),
    end: Math.floor(now.getTime() / 1000),
  };
};

// ── 安全打印 helper（只碰安全字段，绝不碰凭据/完整 Key）────────────────────────
const fmtUsd = (usd: number | null): string => (usd === null ? "—(无限/无数据)" : `$${usd.toFixed(2)}`);
const fmtNum = (n: number | null): string => (n === null ? "null" : String(n));

/** masked 兜底：归一化已产出 masked；这里再加一层保险，绝不让 `sk-` 长串原样进日志。 */
const safeMasked = (masked: string): string => {
  if (/\.{2,}|[•*]/.test(masked)) return masked; // 已含掩码标记 → 安全
  if (masked.startsWith("sk-") && masked.length > 16) return `sk-••••${masked.slice(-4)}`;
  return masked;
};

interface RawBucketDiag {
  bucketCount: number;
  quotaSum: number;
  tokenUsedSum: number;
  /** 一个样本桶的字段名清单（Object.keys；只打名字，帮判断字段名是否对）。 */
  sampleFieldNames: string[];
  /** 同一样本桶里**安全字段**的数值（quota/token/count/ts 类——非凭据），帮判断秒vs毫秒/单位。 */
  sampleNumericFields: Record<string, number>;
}

/** 把任意列表响应解包成数组（兼容裸数组 / {data:[]} / {data:{items|records:[]}} / {items|records:[]}）。 */
const unwrapListLoose = (payload: unknown): unknown[] => {
  if (Array.isArray(payload)) return payload;
  const root = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  if (Array.isArray(root.data)) return root.data;
  if (Array.isArray(root.items)) return root.items;
  if (Array.isArray(root.records)) return root.records;
  const data = (root.data && typeof root.data === "object" ? root.data : {}) as Record<string, unknown>;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.records)) return data.records;
  return [];
};

/**
 * 从 data/self 的原始桶列表抽**安全诊断信息**（桶数 + quota/token 合计 + 一个样本桶字段名/数值）。
 * data/self 不含凭据/Key 明文，故其桶级数值可安全打印，专用于定位字段名·单位·窗口问题。
 */
const diagBuckets = (rawDataSelf: unknown): RawBucketDiag => {
  const buckets = unwrapListLoose(rawDataSelf);
  let quotaSum = 0;
  let tokenUsedSum = 0;
  for (const b of buckets) {
    const rec = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const q = rec.quota;
    if (typeof q === "number" && Number.isFinite(q)) quotaSum += q;
    const t = rec.token_used ?? rec.tokens ?? rec.token;
    if (typeof t === "number" && Number.isFinite(t)) tokenUsedSum += t;
  }
  const sample = (buckets[0] && typeof buckets[0] === "object" ? buckets[0] : {}) as Record<string, unknown>;
  const sampleFieldNames = Object.keys(sample);
  const sampleNumericFields: Record<string, number> = {};
  for (const [k, v] of Object.entries(sample)) {
    // 只收纯数值字段（安全：消耗数值/时间戳/计数，非凭据）。
    if (typeof v === "number" && Number.isFinite(v)) sampleNumericFields[k] = v;
  }
  return { bucketCount: buckets.length, quotaSum, tokenUsedSum, sampleFieldNames, sampleNumericFields };
};

/** 从 log/self/stat 原始响应抽窗口 quota 合计 + 顶层/data 字段名清单（不含凭据）。 */
const diagLogStat = (rawLogStat: unknown): { windowQuota: number | null; rootFieldNames: string[]; dataFieldNames: string[] } => {
  const root = (rawLogStat && typeof rawLogStat === "object" ? rawLogStat : {}) as Record<string, unknown>;
  const data = (root.data && typeof root.data === "object" ? root.data : {}) as Record<string, unknown>;
  const readNum = (src: Record<string, unknown>, key: string): number | null => {
    const v = src[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  const windowQuota = readNum(data, "quota") ?? readNum(root, "quota");
  return {
    windowQuota,
    rootFieldNames: Object.keys(root),
    dataFieldNames: Object.keys(data),
  };
};

const banner = (title: string) => `\n${"━".repeat(72)}\n  ${title}\n${"━".repeat(72)}`;

// ===========================================================================
// LIVE harness（仅 LIVE_QA=1 才真跑；否则整组 skip——保证普通 npm test 干净）
// ===========================================================================
const suite = LIVE ? describe : describe.skip;

suite("LIVE read-path check (manual · requires LIVE_QA=1 + real instance)", () => {
  const baseUrl = process.env.DNAPI_BASE_URL;
  const userId = process.env.DNAPI_USER_ID;
  const token = process.env.DNAPI_TOKEN;

  const haveCreds = Boolean(baseUrl && userId && token);

  // 缺凭据：清晰提示并跳过该用例（不报错、EXIT 干净）。
  const t = haveCreds ? it : it.skip;

  if (LIVE && !haveCreds) {
    // eslint-disable-next-line no-console
    console.warn(
      [
        banner("LIVE_QA=1 但缺少凭据 — 跳过真机校验"),
        "  需要同时设置以下三个环境变量（任一缺失即 skip）：",
        `    DNAPI_BASE_URL  现=${baseUrl ? "<set>" : "<missing>"}`,
        `    DNAPI_USER_ID   现=${userId ? "<set>" : "<missing>"}`,
        `    DNAPI_TOKEN     现=${token ? "<set>(已脱敏不回显)" : "<missing>"}`,
        "  示例（PowerShell）：",
        '    $env:LIVE_QA="1"; $env:DNAPI_BASE_URL="https://..."; $env:DNAPI_USER_ID="1"; $env:DNAPI_TOKEN="sk-..."; npm test -- _live-read-check',
        "",
      ].join("\n"),
    );
  }

  t(
    "loads a real read snapshot and prints a human-readable, credential-free report",
    async () => {
      // 入口断言收窄了 server 字段，这里用 TS 类型保证齐全。
      const window = todayWindowSeconds();
      const server: ReadSnapshotInput["server"] = {
        id: "live-qa",
        baseUrl: baseUrl as string,
        userId: userId as string,
        accessTokenRef: ACCESS_TOKEN_REF,
      };

      // 注入 resolver 绕过 keychain：token 仅在入口内一次解析 → Authorization 头局部明文 → 用毕即弃。
      const resolveSecret: SecretResolver = async () => process.env.DNAPI_TOKEN as string;

      const input: ReadSnapshotInput = {
        server,
        resolveSecret,
        window,
        // fetch 缺省 → 用真实 globalThis.fetch，打真机。
        timeoutMs: 15_000,
      };

      // ── 主路径：调真实归一化入口 ──────────────────────────────────────────
      const snapshot = await loadToolReadSnapshot(input);

      // ── 报告 1/4：账户余额概要 ────────────────────────────────────────────
      const b = snapshot.balance;
      const totalQuota = b.remainQuota === null ? null : b.usedQuota + b.remainQuota;
      // eslint-disable-next-line no-console
      console.log(
        [
          banner("① 账户余额概要  (/api/user/self → normalizeBalance)"),
          `  当前分组         : ${b.currentGroup}`,
          `  请求数           : ${b.requestCount}`,
          `  无限额度         : ${b.unlimitedQuota}`,
          `  换算单位/U       : ${b.quotaPerUnit}  (raw quota / 此值 = $)`,
          `  已用额度(raw)    : ${b.usedQuota}        → 已用 ${fmtUsd(b.usedUsd)}`,
          `  剩余额度(raw)    : ${fmtNum(b.remainQuota)}        → 剩余 ${fmtUsd(b.remainingUsd)}`,
          `  总额度(raw·算)   : ${fmtNum(totalQuota)}        → 总额 ${fmtUsd(
            totalQuota === null ? null : quotaUnitsToUsd(totalQuota, b.quotaPerUnit),
          )}`,
        ].join("\n"),
      );

      // ── 报告 2/4：今日消耗（分维度 + 降级措辞）────────────────────────────
      const s = snapshot.spend;
      // eslint-disable-next-line no-console
      console.log(
        [
          banner("② 今日消耗  (/api/data/self + /api/log/self/stat → normalizeSpend)"),
          `  桶数(data/self)  : ${s.buckets.length}`,
          "  — 钱维度(money) —",
          `    availability   : ${s.money.availability}`,
          `    来源(source)   : ${s.money.source}   (log-stat=取自 log/self/stat·buckets=回落桶合计·none=无数据)`,
          `    窗口quota(raw) : ${fmtNum(s.money.windowQuota)}`,
          `    窗口消耗($)    : ${fmtUsd(s.money.windowQuotaUsd)}`,
          s.money.note ? `    降级措辞       : ${s.money.note}` : "",
          "  — token维度(token) —",
          `    availability   : ${s.token.availability}`,
          s.token.note ? `    降级措辞       : ${s.token.note}` : "",
        ]
          .filter((line) => line !== "")
          .join("\n"),
      );

      // ── 报告 3/4：Key 列表（masked，仅安全字段）──────────────────────────
      const keys = snapshot.keys;
      const head = keys.slice(0, 5).map((k, i) => {
        const usedUsd = quotaUnitsToUsd(k.usage.usedQuota, k.usage.quotaPerUnit);
        const remainUsd =
          k.usage.unlimitedQuota || k.usage.remainQuota === null
            ? null
            : quotaUnitsToUsd(k.usage.remainQuota, k.usage.quotaPerUnit);
        return [
          `    [${i + 1}] ${safeMasked(k.maskedKey)}`,
          `        id=${k.id}  name=${k.name || "—"}  group=${k.groupId || "—"}`,
          `        额度: 已用 ${fmtUsd(usedUsd)} / 剩余 ${fmtUsd(remainUsd)}` +
            `  ${k.usage.unlimitedQuota ? "(无限)" : ""}`,
          `        validity=${k.health.keyValidity.status}  groupReq=${k.health.groupRequest.status}` +
            `${k.expiresAt ? `  过期=${k.expiresAt}` : ""}${k.lastAccessAt ? `  最近访问=${k.lastAccessAt}` : ""}`,
        ].join("\n");
      });
      // eslint-disable-next-line no-console
      console.log(
        [
          banner("③ Key 列表  (/api/token/ → normalizeKey · 仅 masked + 安全字段)"),
          `  数量             : ${keys.length}`,
          `  keysTruncated    : ${snapshot.keysTruncated}`,
          `  前 ${Math.min(5, keys.length)} 个（masked）:`,
          head.length > 0 ? head.join("\n") : "    (无 key)",
        ].join("\n"),
      );

      // ── 报告 4/4：窗口/字段名诊断（直读 client，只打字段名 + 安全数值）────
      // data/self·log/self/stat 不含凭据/Key 明文 → 桶级数值与字段名清单可安全打印。
      // 直接构造 client 取原始 JSON 以暴露**字段名层**（snapshot 已归一化，吞掉了原始形态）。
      const timeWindow: TimeWindowSeconds = {
        startTimestamp: window.start,
        endTimestamp: window.end,
      };
      const accessToken = await resolveSecret(ACCESS_TOKEN_REF);
      const client = new DeployNewApiClient({
        server,
        accessToken,
        timeoutMs: 15_000,
      });

      // 各自 catch → null（端点关闭/降级时不炸诊断段）。
      const rawDataSelf = await client.getDataSelf(timeWindow).catch((e: unknown) => {
        // 只打错误 kind/简短信息（client 已脱敏），绝不打整个错误对象。
        // eslint-disable-next-line no-console
        console.log(`  [diag] getDataSelf 失败: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      const rawLogStat = await client.getLogStat(timeWindow).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.log(`  [diag] getLogStat 失败: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });

      const dataDiag = diagBuckets(rawDataSelf);
      const logDiag = diagLogStat(rawLogStat);
      // eslint-disable-next-line no-console
      console.log(
        [
          banner("④ 窗口/字段名诊断  (定位 start/end·秒vs毫秒·字段名是否对)"),
          `  窗口入参(Unix秒) : start=${window.start}  end=${window.end}  (跨度 ${
            ((window.end - window.start) / 3600).toFixed(2)
          }h)`,
          "  — /api/data/self —",
          `    桶数           : ${dataDiag.bucketCount}`,
          `    quota 合计(raw): ${dataDiag.quotaSum}   → ${fmtUsd(quotaUnitsToUsd(dataDiag.quotaSum, b.quotaPerUnit))}`,
          `    token_used 合计: ${dataDiag.tokenUsedSum}`,
          `    样本桶字段名   : ${dataDiag.sampleFieldNames.length > 0 ? dataDiag.sampleFieldNames.join(", ") : "(无桶)"}`,
          `    样本桶数值字段 : ${
            Object.keys(dataDiag.sampleNumericFields).length > 0
              ? JSON.stringify(dataDiag.sampleNumericFields)
              : "(无桶)"
          }`,
          "      ↑ 判断: 时间戳字段值 ~1.7e9 = 秒(对) / ~1.7e12 = 毫秒(窗口需×1000?); quota/token 字段名是否= quota/token_used",
          "  — /api/log/self/stat —",
          `    窗口quota(raw) : ${fmtNum(logDiag.windowQuota)}   → ${fmtUsd(
            logDiag.windowQuota === null ? null : quotaUnitsToUsd(logDiag.windowQuota, b.quotaPerUnit),
          )}`,
          `    顶层字段名     : ${logDiag.rootFieldNames.join(", ") || "(空)"}`,
          `    data 字段名    : ${logDiag.dataFieldNames.join(", ") || "(空)"}`,
          "      ↑ 判断: 窗口合计是否在 data.quota（归一化按此取）; 若在别处→字段名映射需调整",
          "",
        ].join("\n"),
      );

      // ── 轻量 assert（真机不写死期望值；只验结构契约不破）────────────────
      // 不抛已由上面 await 成功隐含；以下断言形状契约。
      expect(typeof snapshot.fetchedAt).toBe("string");
      // balance.remainingUsd 是 number|null（无限额度→null）。
      const remainOk = snapshot.balance.remainingUsd === null || typeof snapshot.balance.remainingUsd === "number";
      expect(remainOk).toBe(true);
      // balance.usedUsd 恒为 number。
      expect(typeof snapshot.balance.usedUsd).toBe("number");
      // keys 是数组。
      expect(Array.isArray(snapshot.keys)).toBe(true);
      // spend.buckets 是数组；money/token availability 是合法枚举。
      expect(Array.isArray(snapshot.spend.buckets)).toBe(true);
      expect(["available", "no-data"]).toContain(snapshot.spend.money.availability);
      expect(["available", "no-data"]).toContain(snapshot.spend.token.availability);
    },
    60_000,
  );
});
