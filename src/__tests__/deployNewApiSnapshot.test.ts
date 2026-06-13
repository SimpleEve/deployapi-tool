import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_KEY_LIMIT,
  loadToolReadSnapshot,
  maskKeyFragment,
  mergePricingIntoGroups,
  normalizeBalance,
  normalizeGroups,
  normalizeKey,
  normalizePricing,
  normalizeSpend,
  type ReadSnapshotInput,
} from "../lib/deployNewApiSnapshot";
import { DeployNewApiClientError } from "../lib/deployNewApiClient";
import { DEFAULT_QUOTA_PER_UNIT } from "../lib/quota";
import { SPEND_NO_DATA_NOTE, type GroupSnapshot } from "../lib/models";
import type { SecretResolver } from "../lib/configAdapters";

/**
 * 组合器单测（change 001 TODO-G5 · 代码审 P0-3）。
 * 全程注入 fake fetch + fake resolver——不触真实后端、不触真实 Tauri invoke（AC-L1）。
 * 强制断言：access token 明文与完整 Key 零泄露到快照/序列化错误（AC-6 / 安全基线 use-and-discard）。
 */

// ── 零泄露哨兵：fake resolver 返回的已知明文，断言它绝不出现在快照/错误中 ──────────────
const ACCESS_TOKEN_PLAINTEXT = "sk-admin-SECRET-ACCESS-TOKEN-9z9z9z9z9z";
const FULL_KEY_PLAINTEXT = "sk-FULL-LEAKED-KEY-abcdef0123456789abcdef";

const server: ReadSnapshotInput["server"] = {
  id: "deploy-1",
  baseUrl: "https://direct.deploy-api.com/",
  userId: "user_1",
  accessTokenRef: "secure:deploy-newapi/access-token",
};

const window = { start: 1_717_545_600, end: 1_717_632_000 };
const weekWindow = { start: window.start - 6 * 86_400, end: window.end };

/** fake resolver：把哨兵明文交给组合器入口（决策 3 入口内 resolve 的被测对象）。 */
const fakeResolver: SecretResolver = vi.fn(async () => ACCESS_TOKEN_PLAINTEXT);

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  method: string;
  startedAt: number;
}

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { "content-type": "application/json", ...init.headers },
  });

/**
 * 按 URL 路由的 fake fetch。`routes` 把「path 关键字」映射到响应（或响应工厂，可读 query）。
 * 记录每次请求的 url/headers/method/起飞时刻（用于并行性断言）。
 */
const createRoutedFetch = (
  routes: Record<string, (req: CapturedRequest) => Response>,
) => {
  const captured: CapturedRequest[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const req: CapturedRequest = {
      url,
      headers: (init?.headers as Record<string, string>) ?? {},
      method: init?.method ?? "GET",
      startedAt: performance.now(),
    };
    captured.push(req);
    for (const [needle, handler] of Object.entries(routes)) {
      if (url.includes(needle)) return handler(req);
    }
    throw new Error(`Unrouted fetch: ${url}`);
  });
  return { captured, fetchMock: fetchMock as unknown as ReadSnapshotInput["fetch"] };
};

// 端点路由 needle（注意顺序：更具体的 self 子路径——self/groups、data/self、log/self/stat——必须在路由表里
// 排在 /api/user/self 之前，否则 url.includes("/api/user/self") 会先吃掉 /api/user/self/groups 请求）。
const SELF = "/api/user/self";
const GROUPS = "/api/user/self/groups";
const TOKENS = "/api/token/";
const DATA_SELF = "/api/data/self";
const LOG_STAT = "/api/log/self/stat";
// change 006：第 6 端点 /api/pricing。无子串碰撞（与 /api/user/self、/api/token/ 等不重叠），
// 故路由排序对它无要求；但每个 loadToolReadSnapshot 用例仍须挂 PRICING route（否则 Unrouted fetch）。
const PRICING = "/api/pricing";

const baseInput = (
  fetchImpl: ReadSnapshotInput["fetch"],
  overrides: Partial<ReadSnapshotInput> = {},
): ReadSnapshotInput => ({
  server,
  resolveSecret: fakeResolver,
  window,
  fetch: fetchImpl,
  timeoutMs: 1_000,
  ...overrides,
});

// ===========================================================================
// G1 — 余额归一化
// ===========================================================================

describe("normalizeBalance (G1)", () => {
  it("converts quota units to USD and maps fields", () => {
    const balance = normalizeBalance({
      group: "vip",
      used_quota: 1_000_000, // $2
      remain_quota: 2_500_000, // $5
      request_count: 42,
      unlimited_quota: false,
    });

    expect(balance).toMatchObject({
      currentGroup: "vip",
      usedQuota: 1_000_000,
      remainQuota: 2_500_000,
      requestCount: 42,
      unlimitedQuota: false,
      quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
      usedUsd: 2,
      remainingUsd: 5,
    });
  });

  it("returns remainingUsd=null and remainQuota=null for unlimited quota", () => {
    const balance = normalizeBalance({ group: "default", used_quota: 500_000, unlimited_quota: true });
    expect(balance.unlimitedQuota).toBe(true);
    expect(balance.remainQuota).toBeNull();
    expect(balance.remainingUsd).toBeNull();
    expect(balance.usedUsd).toBe(1);
  });

  it("applies safe defaults when fields are missing and unwraps {data:{...}}", () => {
    const balance = normalizeBalance({ data: { used_quota: 500_000 } });
    expect(balance.currentGroup).toBe("default");
    expect(balance.requestCount).toBe(0);
    expect(balance.usedUsd).toBe(1);
  });
});

// ===========================================================================
// G2 — Key 列表归一化（masked / 额度换算 / 过期·最近访问映射 / health 占位 / 零完整明文）
// ===========================================================================

describe("normalizeKey (G2)", () => {
  it("normalizes a token row with masked key, quota conversion and time mapping", () => {
    const key = normalizeKey({
      id: 12,
      name: "codex-fast",
      key: "sk-abc...wxyz",
      group: "research",
      used_quota: 500_000,
      remain_quota: 1_500_000,
      unlimited_quota: false,
      models: "gpt-4.1-mini,claude-3-5-haiku",
      expired_time: 1_717_545_600,
      accessed_time: 1_717_500_000,
    });

    expect(key.id).toBe("12");
    expect(key.name).toBe("codex-fast");
    expect(key.maskedKey).toBe("sk-abc...wxyz");
    expect(key.groupId).toBe("research");
    expect(key.usage.usedQuota).toBe(500_000);
    expect(key.usage.remainQuota).toBe(1_500_000);
    expect(key.usage.totalTokens).toBe(2_000_000);
    expect(key.modelLimits).toEqual(["gpt-4.1-mini", "claude-3-5-haiku"]);
    expect(key.expiresAt).toBe(new Date(1_717_545_600 * 1000).toISOString());
    expect(key.lastAccessAt).toBe(new Date(1_717_500_000 * 1000).toISOString());
  });

  it("places a two-dimension unknown health object (not a scalar) — probing deferred", () => {
    const key = normalizeKey({ id: 5, key: "sk-x...y" });
    // health 必须是对象（两维），不是标量 unknown（REFINEMENTS P2-3）。
    expect(key.health.keyValidity.status).toBe("unknown");
    expect(key.health.groupRequest.status).toBe("unknown");
    expect(key.health.keyValidity.dimension).toBe("key-validity");
    expect(key.health.groupRequest.dimension).toBe("group-real-request");
  });

  it("treats expired_time=-1 (never) and accessed_time=0 (never accessed) as undefined", () => {
    const key = normalizeKey({ id: 7, key: "sk-x...y", expired_time: -1, accessed_time: 0 });
    expect(key.expiresAt).toBeUndefined();
    expect(key.lastAccessAt).toBeUndefined();
  });

  it("force-masks a fragment that looks like a full plaintext key (defense in depth)", () => {
    const masked = maskKeyFragment({ key: FULL_KEY_PLAINTEXT });
    expect(masked).not.toBe(FULL_KEY_PLAINTEXT);
    expect(masked).not.toContain("abcdef0123456789");
    expect(masked.startsWith("sk-••••")).toBe(true);
    // 仅保留尾 4 位。
    expect(masked.endsWith(FULL_KEY_PLAINTEXT.slice(-4))).toBe(true);
  });

  it("falls back to a masked placeholder when no key fragment is present", () => {
    expect(maskKeyFragment({})).toBe("sk-••••");
  });
});

// ===========================================================================
// G3 — 今日消耗归一化 + 决策 2 分维度降级
// ===========================================================================

describe("normalizeSpend (G3 + decision-2 per-dimension degradation)", () => {
  it("normalizes buckets and window sum when both sources have data", () => {
    const spend = normalizeSpend(
      { data: [
        { created_at: 1_717_545_600, quota: 250_000, token_used: 1_200, count: 3 },
        { created_at: 1_717_549_200, quota: 250_000, token_used: 800, count: 2 },
      ] },
      { data: { quota: 500_000 } },
    );

    expect(spend.buckets).toHaveLength(2);
    expect(spend.buckets[0]).toMatchObject({ timestamp: 1_717_545_600, quota: 250_000, quotaUsd: 0.5, tokenUsed: 1_200, count: 3 });
    expect(spend.money.availability).toBe("available");
    expect(spend.money.windowQuota).toBe(500_000);
    expect(spend.money.windowQuotaUsd).toBe(1);
    expect(spend.money.source).toBe("log-stat");
    expect(spend.token.availability).toBe("available");
    expect(spend.token.note).toBeUndefined();
  });

  it("degrades BOTH dimensions to no-data with unified wording when both sources are empty", () => {
    const spend = normalizeSpend({ data: [] }, { data: {} });
    expect(spend.buckets).toEqual([]);
    expect(spend.money.availability).toBe("no-data");
    expect(spend.money.windowQuota).toBeNull();
    expect(spend.money.windowQuotaUsd).toBeNull();
    expect(spend.money.source).toBe("none");
    expect(spend.money.note).toBe(SPEND_NO_DATA_NOTE);
    expect(spend.token.availability).toBe("no-data");
    expect(spend.token.note).toBe(SPEND_NO_DATA_NOTE);
    // 不伪造 0：windowQuota 是 null，不是 0。
    expect(spend.money.windowQuota).not.toBe(0);
  });

  it("decision-2: data/self unavailable → money keeps value via log fallback, token=no-data", () => {
    // DataExportEnabled 关闭：data/self=null（rejection 被 catch 成 null）；log/self/stat 仍给合计。
    const spend = normalizeSpend(null, { data: { quota: 750_000 } });

    // 钱维度：回落 log/self/stat 合计、仍 available。
    expect(spend.money.availability).toBe("available");
    expect(spend.money.windowQuota).toBe(750_000);
    expect(spend.money.windowQuotaUsd).toBe(1.5);
    expect(spend.money.source).toBe("log-stat");
    // token 维度：唯一来源是 data/self 桶 → no-data，不伪造 0、不回落。
    expect(spend.token.availability).toBe("no-data");
    expect(spend.token.note).toBe(SPEND_NO_DATA_NOTE);
    expect(spend.buckets).toEqual([]);
  });

  it("decision-2: log/self/stat unavailable but data/self has buckets → money falls back to bucket sum", () => {
    const spend = normalizeSpend(
      { data: [{ created_at: 1, quota: 100_000, token_used: 10, count: 1 }, { created_at: 2, quota: 400_000, token_used: 20, count: 1 }] },
      null,
    );
    expect(spend.money.availability).toBe("available");
    expect(spend.money.windowQuota).toBe(500_000);
    expect(spend.money.windowQuotaUsd).toBe(1);
    expect(spend.money.source).toBe("buckets");
    expect(spend.token.availability).toBe("available");
  });
});

// ===========================================================================
// G4 — 分组归一化（change 004-real-group-read · §3.A.1 / AC-1…AC-3, AC-5…AC-7）
// 契约：self/groups 的 {组名:{ratio,desc}} map → GroupSnapshot[]，倍率三态 + auto 双判定 +
// desc→desc + routeHint 留空 + 模型族/健康诚实留白 + 剥 data + 键序 + null/异常/空 → []。
// ===========================================================================

describe("normalizeGroups (G4)", () => {
  it("maps a group map to GroupSnapshot[] with id=label=name, desc→desc, routeHint='', numeric ratio (AC-1)", () => {
    const groups = normalizeGroups({
      success: true,
      data: {
        vip: { ratio: 1.5, desc: "VIP 通道" },
        default: { ratio: 1, desc: "默认" },
      },
    });

    expect(groups).toEqual([
      {
        id: "vip",
        label: "vip",
        desc: "VIP 通道",
        routeHint: "",
        ratio: 1.5,
        modelFamilies: [],
        models: [],
        status: "unknown",
      },
      {
        id: "default",
        label: "default",
        desc: "默认",
        routeHint: "",
        ratio: 1,
        modelFamilies: [],
        models: [],
        status: "unknown",
      },
    ]);
  });

  it("maps the auto group ratio via the real '自动' string path → 'auto' (AC-2)", () => {
    // 真实路径：后端对 auto 组 ratio 恒填字符串 "自动"（group.go:43）。
    const groups = normalizeGroups({ data: { auto: { ratio: "自动", desc: "自动选组" } } });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ id: "auto", ratio: "auto", desc: "自动选组", routeHint: "" });
  });

  it("maps a group keyed 'auto' to ratio='auto' via the defensive key path (AC-2 防御冗余)", () => {
    // 防御路径：组名 == "auto" 即归 "auto"（兜底护栏；不臆造「auto 组返回数字 ratio」的真机场景）。
    const groups = normalizeGroups({ data: { auto: { desc: "自动选组" } } });
    expect(groups[0].ratio).toBe("auto");
  });

  it("maps an abnormal ratio (missing / non-numeric non-'自动' / null) to 'unknown' (AC-3)", () => {
    const groups = normalizeGroups({
      data: {
        missing: { desc: "无倍率字段" },
        garbage: { ratio: "??", desc: "非法字符串" },
        nulled: { ratio: null, desc: "null 倍率" },
      },
    });
    expect(groups.map((g) => g.ratio)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it("leaves modelFamilies/models empty and status='unknown' for every group (AC-5 诚实留白)", () => {
    const groups = normalizeGroups({ data: { vip: { ratio: 2, desc: "x" }, auto: { ratio: "自动" } } });
    for (const group of groups) {
      expect(group.modelFamilies).toEqual([]);
      expect(group.models).toEqual([]);
      expect(group.status).toBe("unknown");
    }
  });

  it("produces equivalent output for wrapped {data:{...}} and bare map forms (AC-7 剥 data)", () => {
    const map = { vip: { ratio: 1.5, desc: "VIP" }, std: { ratio: 1, desc: "标准" } };
    const wrapped = normalizeGroups({ success: true, message: "", data: map });
    const bare = normalizeGroups(map);
    expect(wrapped).toEqual(bare);
  });

  it.each([
    { success: true, data: null },
    { success: true, data: [] },
    { success: true, message: "bad data shape", data: "bad" },
  ])("returns [] for successful wrapped responses with non-map data %#", (raw) => {
    expect(normalizeGroups(raw)).toEqual([]);
  });

  it("returns [] for null input (endpoint degradation) and non-map inputs (AC-4 降级 / 异常)", () => {
    expect(normalizeGroups(null)).toEqual([]);
    expect(normalizeGroups(undefined)).toEqual([]);
    expect(normalizeGroups("nope")).toEqual([]);
    expect(normalizeGroups(42)).toEqual([]);
    expect(normalizeGroups([{ ratio: 1 }])).toEqual([]);
  });

  it("returns [] for a successful empty data map (AC-6 成功空 vs 降级空 区分)", () => {
    // 后端成功回空（该用户无 usable 分组）：{success:true,data:{}} → []，走成功路径而非 catch 兜底。
    expect(normalizeGroups({ success: true, data: {} })).toEqual([]);
    expect(normalizeGroups({})).toEqual([]);
  });

  it("omits desc when the backend entry has no desc (no throw)", () => {
    const groups = normalizeGroups({ data: { bare: { ratio: 1 } } });
    expect(groups[0].desc).toBeUndefined();
    expect("desc" in groups[0]).toBe(true); // 字段在但值为 undefined（不抛、不漏键序）。
  });

  it("preserves the backend map key order in the produced array", () => {
    const groups = normalizeGroups({
      data: {
        zeta: { ratio: 1, desc: "z" },
        alpha: { ratio: 1, desc: "a" },
        middle: { ratio: 1, desc: "m" },
      },
    });
    expect(groups.map((g) => g.id)).toEqual(["zeta", "alpha", "middle"]);
  });
});

// ===========================================================================
// G5a — normalizePricing（change 006-pricing-read · §3.A.1 / TODO-S2 / AC-7）
// 契约：剥**顶层** data/vendors/group_ratio（非 root.data 套娃）；enable_groups 复数；vendor id→name map；
// group_ratio map；空 model_name 跳过；vendor_id omitempty(0/缺)→null；null/异常入参 → 空结构。
// ===========================================================================

describe("normalizePricing (G5a)", () => {
  it("strips top-level data/vendors/group_ratio (NOT root.data as map) — AC-7", () => {
    const pricing = normalizePricing({
      success: true,
      data: [
        { model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"], vendor_id: 1 },
        { model_name: "claude-3", model_ratio: 3, enable_groups: ["all"], vendor_id: 2, owner_by: "Anthropic" },
      ],
      vendors: [{ id: 1, name: "OpenAI" }, { id: 2, name: "Anthropic" }],
      group_ratio: { vip: 1.5, default: 1 },
    });

    // data 解为含两项的数组（剥 root.data 取数组、非把 data 当 map 套娃）。
    expect(pricing.data).toHaveLength(2);
    expect(pricing.data[0]).toEqual({
      modelName: "gpt-4o",
      modelRatio: 2.5,
      enableGroups: ["vip"],
      vendorId: 1,
      ownerBy: "",
    });
    expect(pricing.data[1]).toMatchObject({ modelName: "claude-3", enableGroups: ["all"], vendorId: 2, ownerBy: "Anthropic" });
    // vendors → Map<id,name>。
    expect(pricing.vendors.get(1)).toBe("OpenAI");
    expect(pricing.vendors.get(2)).toBe("Anthropic");
    // group_ratio map。
    expect(pricing.groupRatio).toEqual({ vip: 1.5, default: 1 });
  });

  it("reads enable_groups (plural tag) verbatim incl. 'all'; missing/non-array → []", () => {
    const pricing = normalizePricing({
      data: [
        { model_name: "a", enable_groups: ["all", "vip"] },
        { model_name: "b" }, // 缺 enable_groups
        { model_name: "c", enable_groups: "nope" }, // 非数组
      ],
    });
    expect(pricing.data.map((m) => m.enableGroups)).toEqual([["all", "vip"], [], []]);
  });

  it("skips models with an empty/missing model_name (no empty-id models)", () => {
    const pricing = normalizePricing({
      data: [
        { model_name: "", enable_groups: ["vip"] },
        { enable_groups: ["vip"] }, // 缺 model_name
        { model_name: "real", enable_groups: ["vip"] },
      ],
    });
    expect(pricing.data.map((m) => m.modelName)).toEqual(["real"]);
  });

  it("maps vendor_id omitempty (0 / missing) to null (→ owner_by fallback at merge), model_ratio missing → 0", () => {
    const pricing = normalizePricing({
      data: [
        { model_name: "a", enable_groups: ["g"] }, // 无 vendor_id（omitempty 缺省）、无 model_ratio
        { model_name: "b", enable_groups: ["g"], vendor_id: 0 }, // vendor_id 显式 0（视为未配）
        { model_name: "c", enable_groups: ["g"], vendor_id: 5, model_ratio: 4 },
      ],
    });
    expect(pricing.data[0]).toMatchObject({ vendorId: null, modelRatio: 0 });
    expect(pricing.data[1].vendorId).toBe(0);
    expect(pricing.data[2]).toMatchObject({ vendorId: 5, modelRatio: 4 });
  });

  it("builds the vendor map, skipping entries missing id or name; filters non-numeric group_ratio values", () => {
    const pricing = normalizePricing({
      vendors: [{ id: 1, name: "V1" }, { id: 2 }, { name: "no-id" }, { id: 3, name: "" }],
      group_ratio: { vip: 1.5, bad: "x", nan: null },
    });
    expect([...pricing.vendors.entries()]).toEqual([[1, "V1"]]);
    expect(pricing.groupRatio).toEqual({ vip: 1.5 });
  });

  it("returns an empty structure for null (endpoint degradation) and non-object inputs", () => {
    for (const input of [null, undefined, 42, "x"]) {
      const pricing = normalizePricing(input);
      expect(pricing.data).toEqual([]);
      expect(pricing.vendors.size).toBe(0);
      expect(pricing.groupRatio).toEqual({});
    }
    // 空对象 {} → 空结构（无 data/vendors/group_ratio 键）。
    const empty = normalizePricing({});
    expect(empty.data).toEqual([]);
    expect(empty.vendors.size).toBe(0);
    expect(empty.groupRatio).toEqual({});
  });
});

// ===========================================================================
// G5b — mergePricingIntoGroups（change 006 · §3.A.1 / TODO-S3 / AC-1…AC-6）
// 契约：models（enable_groups "all"/includes、去重、data 顺序）+ modelFamilies（vendor 三态回落、去重）+
// 组级 ratio 不覆盖（仅 unknown 时 group_ratio 回落）+ desc/label/id/routeHint/status 透传 + 空 pricing → 退化 004。
// ===========================================================================

/** 构造 GroupSnapshot 测试夹具（normalizeGroups 产出形状；models/modelFamilies 默认空、status unknown）。 */
const grp = (over: Partial<GroupSnapshot> & Pick<GroupSnapshot, "id" | "ratio">): GroupSnapshot => ({
  label: over.id,
  routeHint: "",
  modelFamilies: [],
  models: [],
  status: "unknown",
  ...over,
});

describe("mergePricingIntoGroups (G5b)", () => {
  it("fills models (includes group id) + modelFamilies (vendor id→name) by data order, deduped; ratio from self/groups (AC-1)", () => {
    const groups = [grp({ id: "vip", ratio: 1.5, desc: "VIP" })];
    const pricing = normalizePricing({
      data: [
        { model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"], vendor_id: 1 },
        { model_name: "claude-3", model_ratio: 3, enable_groups: ["vip"], vendor_id: 2 },
        { model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"], vendor_id: 1 }, // 重复 → 去重
      ],
      vendors: [{ id: 1, name: "OpenAI" }, { id: 2, name: "Anthropic" }],
      group_ratio: { vip: 1.5 },
    });

    const [vip] = mergePricingIntoGroups(groups, pricing);
    expect(vip.models).toEqual(["gpt-4o", "claude-3"]); // 去重 + data 顺序
    expect(vip.modelFamilies).toEqual(["OpenAI", "Anthropic"]);
    // 组级 ratio 取自 self/groups（非 group_ratio 覆盖）；desc/routeHint 保 004 值。
    expect(vip.ratio).toBe(1.5);
    expect(vip.desc).toBe("VIP");
    expect(vip.routeHint).toBe("");
  });

  it("'all' semantics: an 'all' model applies to every group, '<group>' only to that group (AC-2)", () => {
    const groups = [grp({ id: "vip", ratio: 1.5 }), grp({ id: "default", ratio: 1 })];
    const pricing = normalizePricing({
      data: [
        { model_name: "shared", enable_groups: ["all"], vendor_id: 1 },
        { model_name: "vip-only", enable_groups: ["vip"], vendor_id: 1 },
      ],
      vendors: [{ id: 1, name: "OpenAI" }],
    });

    const [vip, def] = mergePricingIntoGroups(groups, pricing);
    expect(vip.models).toEqual(["shared", "vip-only"]);
    expect(def.models).toEqual(["shared"]); // 仅 "all" 命中、不含 vip-only
    expect(vip.modelFamilies).toEqual(["OpenAI"]);
    expect(def.modelFamilies).toEqual(["OpenAI"]);
  });

  it("'all' is matched as the all-groups sentinel, not as an ordinary group name equal to G.id", () => {
    // 断言级约束：一个 id 恰为 "all" 的组不应吃掉「仅 enable_groups:['vip'] 的模型」（证明 "all" 是哨兵、非普通组名比对）。
    const groups = [grp({ id: "all", ratio: 1 })];
    const pricing = normalizePricing({
      data: [
        { model_name: "everywhere", enable_groups: ["all"] },
        { model_name: "vip-only", enable_groups: ["vip"] },
      ],
    });
    const [allGroup] = mergePricingIntoGroups(groups, pricing);
    // "all" 组收到 enable_groups:["all"] 的模型（哨兵命中），但不应收到 enable_groups:["vip"] 的模型。
    expect(allGroup.models).toEqual(["everywhere"]);
    expect(allGroup.models).not.toContain("vip-only");
  });

  it("modelFamilies vendor three-state fallback: vendor_id→name / owner_by / neither→not counted (no 'unknown' family) (AC-3)", () => {
    const groups = [grp({ id: "g", ratio: 1 })];
    const pricing = normalizePricing({
      data: [
        { model_name: "a", enable_groups: ["g"], vendor_id: 1 }, // vendor 命中
        { model_name: "b", enable_groups: ["g"], owner_by: "LegacyCorp" }, // 无 vendor_id → owner_by
        { model_name: "c", enable_groups: ["g"] }, // vendor_id 与 owner_by 都无 → 不计入
      ],
      vendors: [{ id: 1, name: "OpenAI" }],
    });

    const [g] = mergePricingIntoGroups(groups, pricing);
    expect(g.models).toEqual(["a", "b", "c"]);
    expect(g.modelFamilies).toEqual(["OpenAI", "LegacyCorp"]); // c 不贡献族、无 "unknown" 族
  });

  it("dedupes modelFamilies when multiple models share a vendor", () => {
    const groups = [grp({ id: "g", ratio: 1 })];
    const pricing = normalizePricing({
      data: [
        { model_name: "a", enable_groups: ["g"], vendor_id: 1 },
        { model_name: "b", enable_groups: ["g"], vendor_id: 1 },
      ],
      vendors: [{ id: 1, name: "OpenAI" }],
    });
    expect(mergePricingIntoGroups(groups, pricing)[0].modelFamilies).toEqual(["OpenAI"]);
  });

  it("treats vendor_id===0 as 'no vendor' and falls back to owner_by (not a vendor-0 family)", () => {
    const groups = [grp({ id: "g", ratio: 1 })];
    const pricing = normalizePricing({
      data: [{ model_name: "a", enable_groups: ["g"], vendor_id: 0, owner_by: "ZeroCorp" }],
      vendors: [{ id: 0, name: "SHOULD-NOT-USE" }],
    });
    expect(mergePricingIntoGroups(groups, pricing)[0].modelFamilies).toEqual(["ZeroCorp"]);
  });

  it("NEVER overrides a valid self/groups ratio with pricing group_ratio (hard constraint, AC-5)", () => {
    const groups = [grp({ id: "vip", ratio: 1.5 })];
    const pricing = normalizePricing({ group_ratio: { vip: 9.9 } }); // 两源冲突
    const [vip] = mergePricingIntoGroups(groups, pricing);
    // self/groups 赢：1.5 保留，pricing group_ratio 的 9.9 不参与、不覆盖。
    expect(vip.ratio).toBe(1.5);
    expect(vip.ratio).not.toBe(9.9);
  });

  it("does NOT override an 'auto' self/groups ratio with group_ratio (only 'unknown' triggers fallback, AC-5/AC-6)", () => {
    const groups = [grp({ id: "auto", ratio: "auto" })];
    const pricing = normalizePricing({ group_ratio: { auto: 2.0 } });
    expect(mergePricingIntoGroups(groups, pricing)[0].ratio).toBe("auto");
  });

  it("falls back to group_ratio ONLY when self/groups ratio is 'unknown' (AC-6)", () => {
    const groups = [grp({ id: "thatGroup", ratio: "unknown" })];
    const pricing = normalizePricing({ group_ratio: { thatGroup: 2.0 } });
    expect(mergePricingIntoGroups(groups, pricing)[0].ratio).toBe(2.0);
  });

  it("keeps ratio 'unknown' when self/groups is 'unknown' and group_ratio lacks the group (no fabrication)", () => {
    const groups = [grp({ id: "thatGroup", ratio: "unknown" })];
    const pricing = normalizePricing({ group_ratio: { otherGroup: 2.0 } });
    expect(mergePricingIntoGroups(groups, pricing)[0].ratio).toBe("unknown");
  });

  it("empty pricing (endpoint degradation) → keeps input models/modelFamilies + ratio unchanged (404 fallback, AC-4 merge side)", () => {
    const groups = [grp({ id: "vip", ratio: 1.5, desc: "VIP", models: [], modelFamilies: [] })];
    const merged = mergePricingIntoGroups(groups, normalizePricing(null));
    expect(merged[0].models).toEqual([]);
    expect(merged[0].modelFamilies).toEqual([]);
    expect(merged[0].ratio).toBe(1.5);
    expect(merged[0].desc).toBe("VIP");
  });

  it("passes desc/label/id/routeHint/status through unchanged from the input group", () => {
    const groups = [grp({ id: "vip", label: "VIP Label", ratio: 1.5, desc: "VIP", routeHint: "", status: "unknown" })];
    const pricing = normalizePricing({
      data: [{ model_name: "m", enable_groups: ["vip"], vendor_id: 1 }],
      vendors: [{ id: 1, name: "OpenAI" }],
    });
    const [vip] = mergePricingIntoGroups(groups, pricing);
    expect(vip).toMatchObject({ id: "vip", label: "VIP Label", desc: "VIP", routeHint: "", status: "unknown" });
  });
});

// ===========================================================================
// S2/S3 — 组合器入口：并行 / 翻页截断 / 装配 / 安全
// ===========================================================================

const okBalance = () => jsonResponse({ group: "vip", used_quota: 500_000, remain_quota: 1_500_000, request_count: 7, unlimited_quota: false });
const okTokensPage = (rows: unknown[]) => jsonResponse({ data: rows });
const okDataSelf = () => jsonResponse({ data: [{ created_at: window.start, quota: 250_000, token_used: 500, count: 2 }] });
const okLogStat = () => jsonResponse({ data: { quota: 250_000 } });
// change 004：默认 self/groups 响应（成功空 map → groups=[]）。需真实分组的用例覆写此 route（GROUPS 必须排在 SELF 之前）。
const okGroupsEmpty = () => jsonResponse({ success: true, data: {} });
// change 006：默认 pricing 响应（成功空载荷 → 各组 models/modelFamilies 退 []、组级 ratio 不变）。
// 需真实 pricing 合并的用例覆写此 route。
const okPricingEmpty = () => jsonResponse({ success: true, data: [], vendors: [], group_ratio: {} });

describe("loadToolReadSnapshot (S2/S3 entry)", () => {
  it("fires all five endpoints in parallel and assembles a four-part snapshot incl. real groups (AC-1)", async () => {
    // change 004：第 5 端点 listGroups 接入——GROUPS 路由必须排在 SELF 之前（self/groups ⊃ self 子串）。
    const { captured, fetchMock } = createRoutedFetch({
      [GROUPS]: () => jsonResponse({
        success: true,
        data: { vip: { ratio: 1.5, desc: "VIP 通道" }, default: { ratio: 1, desc: "默认" } },
      }),
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: "sk-a...z", group: "g", used_quota: 0, remain_quota: 100, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));

    // 四块齐备（含真实分组；本用例 pricing 空 → models/families 留空，组级 ratio 取 self/groups）。
    expect(snapshot.balance.currentGroup).toBe("vip");
    expect(snapshot.balance.remainingUsd).toBe(3);
    expect(snapshot.keys).toHaveLength(1);
    expect(snapshot.keys[0].maskedKey).toBe("sk-a...z");
    expect(snapshot.spend.buckets).toHaveLength(1);
    expect(snapshot.spend.money.availability).toBe("available");
    expect(snapshot.spend.token.availability).toBe("available");
    expect(snapshot.weekSpend.buckets).toHaveLength(1);
    expect(snapshot.weekSpend.money.source).toBe("buckets");
    expect(snapshot.weekSpend.token.availability).toBe("available");
    // 真实分组进快照（倍率/描述真实、routeHint 空串、模型族/健康留白）。
    expect(snapshot.groups).toEqual([
      { id: "vip", label: "vip", desc: "VIP 通道", routeHint: "", ratio: 1.5, modelFamilies: [], models: [], status: "unknown" },
      { id: "default", label: "default", desc: "默认", routeHint: "", ratio: 1, modelFamilies: [], models: [], status: "unknown" },
    ]);
    expect(snapshot.server).toEqual({ id: "deploy-1", baseUrl: "https://direct.deploy-api.com/", userId: "user_1" });
    expect(snapshot.keysTruncated).toBe(false);
    expect(typeof snapshot.fetchedAt).toBe("string");

    // 五端点都打到了（self / token / data/self / log/self/stat / self/groups 各至少一次）。
    const urls = captured.map((r) => r.url);
    expect(urls.some((u) => u.includes("/api/user/self/groups"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/token/"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/data/self"))).toBe(true);
    expect(urls.some((u) => u.includes("/api/log/self/stat"))).toBe(true);
    // 余额读出的裸 /api/user/self（排除 self/groups 子路径）也命中。
    expect(urls.some((u) => u.includes("/api/user/self") && !u.includes("/groups"))).toBe(true);

    // 并行性：五端点首发请求几乎同时起飞（组合器未串行 await 第一个再发第二个）。
    const firstOf = (needle: string) => captured.find((r) => r.url.includes(needle))!.startedAt;
    const starts = [
      firstOf("/api/user/self/groups"),
      firstOf("/api/token/"),
      firstOf("/api/data/self"),
      firstOf("/api/log/self/stat"),
    ];
    const spread = Math.max(...starts) - Math.min(...starts);
    expect(spread).toBeLessThan(50);
  });

  it("sends management auth headers + correct day/week window query on spend endpoints", async () => {
    const { captured, fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([]),
      [SELF]: okBalance,
    });

    await loadToolReadSnapshot(baseInput(fetchMock, { weekWindow }));

    const dataReqs = captured.filter((r) => r.url.includes("/api/data/self"));
    expect(dataReqs).toHaveLength(2);
    const dayDataReq = dataReqs.find((r) => r.url.includes(`start_timestamp=${window.start}`))!;
    expect(dayDataReq.url).toContain(`end_timestamp=${window.end}`);
    expect(dayDataReq.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN_PLAINTEXT}`);
    expect(dayDataReq.headers["New-Api-User"]).toBe("user_1");
    const weekDataReq = dataReqs.find((r) => r.url.includes(`start_timestamp=${weekWindow.start}`))!;
    expect(weekDataReq.url).toContain(`end_timestamp=${weekWindow.end}`);
    expect(weekDataReq.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN_PLAINTEXT}`);
    expect(weekDataReq.headers["New-Api-User"]).toBe("user_1");

    const logReqs = captured.filter((r) => r.url.includes("/api/log/self/stat"));
    expect(logReqs).toHaveLength(1);
    const logReq = logReqs[0];
    expect(logReq.url).toContain(`start_timestamp=${window.start}`);
    expect(logReq.url).toContain(`end_timestamp=${window.end}`);
    expect(logReq.headers["New-Api-User"]).toBe("user_1");
  });

  it("paginates tokens to completion and stops at the page limit with keysTruncated", async () => {
    const pageSize = 2;
    const pageLimit = 3;
    const makeRow = (id: number) => ({ id, name: `k${id}`, key: `sk-${id}...z`, group: "g", used_quota: 0, remain_quota: 1, unlimited_quota: false });

    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: (req) => {
        // 0-based p；每页 2 行，足以触发翻页与上限截断。
        if (req.url.includes("p=0")) return okTokensPage([makeRow(1), makeRow(2)]);
        if (req.url.includes("p=1")) return okTokensPage([makeRow(3), makeRow(4)]);
        return okTokensPage([]);
      },
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock, { pageSize, pageLimit }));

    // 上限 3：取到 1,2,3 后截断（第 4 行不进）。
    expect(snapshot.keys.map((k) => k.id)).toEqual(["1", "2", "3"]);
    expect(snapshot.keysTruncated).toBe(true);
  });

  it("paginates tokens to completion without truncation when under the limit", async () => {
    const makeRow = (id: number) => ({ id, name: `k${id}`, key: `sk-${id}...z`, group: "g", used_quota: 0, remain_quota: 1, unlimited_quota: false });
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: (req) => {
        if (req.url.includes("p=0")) return okTokensPage([makeRow(1), makeRow(2)]);
        // 第二页不足一页 → 取全完成。
        return okTokensPage([makeRow(3)]);
      },
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock, { pageSize: 2, pageLimit: 100 }));
    expect(snapshot.keys.map((k) => k.id)).toEqual(["1", "2", "3"]);
    expect(snapshot.keysTruncated).toBe(false);
  });

  it("uses default key limit when not overridden", () => {
    expect(DEFAULT_KEY_LIMIT).toBe(1_000);
  });

  it("degrades spend (both dims) when data/self and log/self/stat both reject — other reads unaffected (AC-3)", async () => {
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: () => jsonResponse({ message: "stats disabled" }, { status: 400, statusText: "disabled" }),
      [DATA_SELF]: () => jsonResponse({ message: "DataExportEnabled is off" }, { status: 400, statusText: "disabled" }),
      [TOKENS]: () => okTokensPage([{ id: 9, name: "k9", key: "sk-9...z", group: "g", used_quota: 0, remain_quota: 1, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));

    // 消耗降级，但余额/Key 列表不受影响。
    expect(snapshot.spend.money.availability).toBe("no-data");
    expect(snapshot.spend.token.availability).toBe("no-data");
    expect(snapshot.spend.money.note).toBe(SPEND_NO_DATA_NOTE);
    expect(snapshot.balance.currentGroup).toBe("vip");
    expect(snapshot.keys).toHaveLength(1);
  });

  it("decision-2 over the wire: data/self 4xx but log/self/stat ok → money available, token no-data", async () => {
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: () => jsonResponse({ data: { quota: 900_000 } }),
      [DATA_SELF]: () => jsonResponse({ message: "DataExportEnabled is off" }, { status: 400, statusText: "disabled" }),
      [TOKENS]: () => okTokensPage([]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));
    expect(snapshot.spend.money.availability).toBe("available");
    expect(snapshot.spend.money.windowQuota).toBe(900_000);
    expect(snapshot.spend.money.windowQuotaUsd).toBe(1.8);
    expect(snapshot.spend.token.availability).toBe("no-data");
  });

  it("propagates an 8-kind classified error when a load-bearing endpoint (self) fails", async () => {
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([]),
      [SELF]: () => jsonResponse({ error: "quota exhausted" }, { status: 429, statusText: "Too Many Requests" }),
    });

    let thrown: unknown;
    try {
      await loadToolReadSnapshot(baseInput(fetchMock));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DeployNewApiClientError);
    expect(thrown).toMatchObject({ kind: "quota", status: 429 });
  });

  it("degrades groups to [] when listGroups rejects — balance/keys unaffected, snapshot does not throw (change 004 AC-4)", async () => {
    // listGroups 端点 rejection（4xx）但 getSelf/listTokens 正常 → groups=[]、整快照不抛、承重读出正常。
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: () => jsonResponse({ message: "forbidden" }, { status: 403, statusText: "forbidden" }),
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: "sk-a...z", group: "g", used_quota: 0, remain_quota: 100, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));

    // 分组降级为空（与今日消耗同侧降级），不进抛错路径。
    expect(snapshot.groups).toEqual([]);
    // 承重读出不受影响。
    expect(snapshot.balance.currentGroup).toBe("vip");
    expect(snapshot.keys).toHaveLength(1);
    expect(snapshot.keys[0].maskedKey).toBe("sk-a...z");
  });

  it("degrades groups to [] when a successful self/groups returns an empty data map (change 004 AC-6 成功空)", async () => {
    // 成功路径回空（该用户无 usable 分组）→ groups=[]，整快照成功（非降级 catch 兜底）。
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: "sk-a...z", group: "g", used_quota: 0, remain_quota: 100, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));
    expect(snapshot.groups).toEqual([]);
    expect(snapshot.balance.currentGroup).toBe("vip");
    expect(snapshot.keys).toHaveLength(1);
  });

  it("merges pricing into groups over the wire: models/modelFamilies filled, ratio from self/groups (change 006 AC-1)", async () => {
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: () => jsonResponse({ success: true, data: { vip: { ratio: 1.5, desc: "VIP" } } }),
      [PRICING]: () => jsonResponse({
        success: true,
        data: [
          { model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"], vendor_id: 1 },
          { model_name: "claude-3", model_ratio: 3, enable_groups: ["vip"], vendor_id: 2 },
        ],
        vendors: [{ id: 1, name: "OpenAI" }, { id: 2, name: "Anthropic" }],
        group_ratio: { vip: 9.9 }, // 冲突值：必须不覆盖 self/groups 的 1.5。
      }),
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));

    expect(snapshot.groups).toHaveLength(1);
    expect(snapshot.groups[0]).toMatchObject({
      id: "vip",
      desc: "VIP",
      routeHint: "",
      ratio: 1.5, // self/groups 为准，group_ratio 9.9 不覆盖（AC-5 over the wire）。
      models: ["gpt-4o", "claude-3"],
      modelFamilies: ["OpenAI", "Anthropic"],
      status: "unknown",
    });
  });

  it("degrades pricing dimension when getPricing rejects: models/families=[], ratio unchanged, load-bearing reads unaffected (change 006 AC-4)", async () => {
    // getPricing 端点 rejection（4xx）但 getSelf/listTokens/listGroups 正常 → 各组 models/modelFamilies 退 []、
    // 组级 ratio 不变、整快照不抛、承重读出正常。
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: () => jsonResponse({ success: true, data: { vip: { ratio: 1.5, desc: "VIP" } } }),
      [PRICING]: () => jsonResponse({ message: "forbidden" }, { status: 403, statusText: "forbidden" }),
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: "sk-a...z", group: "g", used_quota: 0, remain_quota: 100, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));

    // pricing 降级：models/families 退 []、组级 ratio 取自 self/groups 不变（退化到 004 行为）。
    expect(snapshot.groups).toHaveLength(1);
    expect(snapshot.groups[0]).toMatchObject({ id: "vip", ratio: 1.5, models: [], modelFamilies: [] });
    // 承重读出不受影响、整快照不抛。
    expect(snapshot.balance.currentGroup).toBe("vip");
    expect(snapshot.keys).toHaveLength(1);
    expect(snapshot.keys[0].maskedKey).toBe("sk-a...z");
  });

  it("fails with auth and does NOT call fetch when the resolver yields no token material", async () => {
    const fetchMock = vi.fn() as unknown as ReadSnapshotInput["fetch"];
    const emptyResolver: SecretResolver = vi.fn(async () => "");

    let thrown: unknown;
    try {
      await loadToolReadSnapshot(baseInput(fetchMock, { resolveSecret: emptyResolver }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DeployNewApiClientError);
    expect(thrown).toMatchObject({ kind: "auth" });
    expect(fetchMock as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 零泄露（AC-6 / 决策 3 use-and-discard）—— 强制断言
  // =========================================================================

  it("never leaks the access-token plaintext into the snapshot payload", async () => {
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: "sk-a...z", group: "g", used_quota: 0, remain_quota: 1, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(ACCESS_TOKEN_PLAINTEXT);
    expect(serialized).not.toContain("SECRET-ACCESS-TOKEN");
  });

  it("never leaks a full plaintext Key into the snapshot even if the backend returns one", async () => {
    // 后端 token 列表项里混入完整明文 Key（异常/恶意场景）——快照绝不能原样带出。
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([{ id: 1, name: "k1", key: FULL_KEY_PLAINTEXT, group: "g", used_quota: 0, remain_quota: 1, unlimited_quota: false }]),
      [SELF]: okBalance,
    });

    const snapshot = await loadToolReadSnapshot(baseInput(fetchMock));
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(FULL_KEY_PLAINTEXT);
    expect(serialized).not.toContain("abcdef0123456789");
    // masked 形态仍在（尾 4 位）。
    expect(snapshot.keys[0].maskedKey.endsWith(FULL_KEY_PLAINTEXT.slice(-4))).toBe(true);
  });

  it("never leaks the access-token plaintext into a serialized classified error", async () => {
    // 后端错误体里回显 access token（脱敏路径被测）——抛出的错误序列化后不得含明文。
    const { fetchMock } = createRoutedFetch({
      [GROUPS]: okGroupsEmpty,
      [PRICING]: okPricingEmpty,
      [LOG_STAT]: okLogStat,
      [DATA_SELF]: okDataSelf,
      [TOKENS]: () => okTokensPage([]),
      [SELF]: () => jsonResponse(
        { error: `auth failed for Authorization: Bearer ${ACCESS_TOKEN_PLAINTEXT}` },
        { status: 401, statusText: `bad token Bearer ${ACCESS_TOKEN_PLAINTEXT}` },
      ),
    });

    let thrown: unknown;
    try {
      await loadToolReadSnapshot(baseInput(fetchMock));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DeployNewApiClientError);
    const err = thrown as DeployNewApiClientError;
    const serialized = JSON.stringify({ message: err.message, details: err.details, status: err.status });
    expect(serialized).not.toContain(ACCESS_TOKEN_PLAINTEXT);
    expect(err.message).not.toContain(ACCESS_TOKEN_PLAINTEXT);
  });
});
