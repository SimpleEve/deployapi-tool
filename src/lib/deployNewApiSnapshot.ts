/**
 * newapi-client 读快照组合器（change 001-bootstrap-read-snapshot · 决策 1 强制独立落点）。
 *
 * 分层（决策 1）：传输层 `deployNewApiClient.ts` 只「带鉴权打一个端点 + 8-kind 分类 + 脱敏」并返回后端原始 JSON；
 * 本组合器负责「**并行**打齐余额/Token 列表/今日消耗四组只读端点 + 把原始字段归一化为域模型 + 决策 2 分维度降级」，
 * 对上层产出一份 `ToolReadSnapshot`。传输层不承担归一化、不被组合逻辑撑胀。
 *
 * 安全接缝（决策 3 / 安全基线 use-and-discard，AC-6）：
 *   入口 `loadToolReadSnapshot` 收**注入的 `SecretResolver` + `accessTokenRef`**（而非已解析明文串）。
 *   入口内 `await resolveSecret(accessTokenRef)` 一次 → token 明文**仅作局部变量** → 传入 `DeployNewApiClient` 构造 →
 *   用毕即弃。token 明文**不写入返回值、不进任何日志、不进 catch 的错误字段**（client 已对错误经 `redactSecret`）。
 *   调用方（app-state）只注入 resolver+ref、永不接触明文。归一化产物里 Key 一律 masked、绝不含完整明文 Key。
 *
 * 决策 2 今日消耗双源 + 分维度降级：
 *   `/api/data/self` 为时序主源（唯一同时给「钱 quota」+「token_used」的桶级接口）；`/api/log/self/stat` 作窗口 quota 合计佐证；
 *   两者都拉、各取所长。`DataExportEnabled` 关闭 → data/self 不可用时：**钱维度回落** log/self/stat 的 quota 合计、
 *   **token 维度**走统一「无消耗数据（未开启统计或无消耗）」语义（不伪造 0、不报错）。见 `models.ts` 的 SpendReadout 分维度结构。
 *
 * 分组（change 004-real-group-read）：第 5 端点 `listGroups`（`/api/user/self/groups`）作降级能力读出，
 *   `normalizeGroups` 把组名→{ratio,desc} map 归一化为 `GroupSnapshot[]`（倍率/描述本片落地）。
 *
 * pricing 合并维度（change 006-pricing-read）：第 6 端点 `getPricing`（`/api/pricing`）作降级能力读出，
 *   `normalizePricing` 剥顶层 data/vendors/group_ratio → `NormalizedPricing`，`mergePricingIntoGroups`
 *   按 `enable_groups`（含 `"all"`）填每组 `models`、按 `vendor_id`⋈`vendors`（缺则 `owner_by`）填 `modelFamilies`；
 *   组级 `ratio` 仍以 self/groups 为准（pricing `group_ratio` 仅在该组 `ratio==="unknown"` 时次源回落、绝不覆盖）。
 *   真实健康 `status` 仍 defer 切片 B（标 unknown）、`routeHint` 仍留空串（004 裁定，本片不碰）。
 *
 * defer（不在本片）：/v1/models 探针、relay、createToken、完整 Key 读快照外编排；
 *   倍率历史/涨跌/事件归 group-monitor（002）、on-refresh 捕获/调度归 app-state（005）。
 */

import {
  DeployNewApiClient,
  type DeployNewApiFetch,
  type TimeWindowSeconds,
} from "./deployNewApiClient";
import {
  DEFAULT_QUOTA_PER_UNIT,
  quotaUnitsToUsd,
} from "./quota";
import {
  SPEND_NO_DATA_NOTE,
  type AccountBalanceSummary,
  type GroupSnapshot,
  type ReadKeySnapshot,
  type ServerProfile,
  type SpendBucket,
  type SpendMoneyReadout,
  type SpendReadout,
  type SpendTokenReadout,
  type ToolReadSnapshot,
  type TokenHealth,
  type UsageSnapshot,
} from "./models";

import type { SecretResolver } from "./configAdapters";
export type { SecretResolver };

/** 翻页总量上限默认值（spec §3.4「设合理页大小与总量上限」；超此即停并标 keysTruncated）。 */
export const DEFAULT_PAGE_SIZE = 100;
export const DEFAULT_KEY_LIMIT = 1_000;

/**
 * 读快照入口入参（change §4.3 TODO-S2 签名）。
 * 入口接 `resolveSecret` + `server.accessTokenRef`（决策 3：入口内 resolve），**不**接已解析明文串。
 */
export interface ReadSnapshotInput {
  server: Pick<ServerProfile, "id" | "baseUrl" | "userId" | "accessTokenRef">;
  /** 注入的 secretRef→明文解析器（生产传 credentialStore.resolve；测试注入 fake）。 */
  resolveSecret: SecretResolver;
  /** 账户消耗时间窗口（Unix 秒，≤30 天约束由上层保证；本片按给定窗口拉）。对外用 {start,end}。 */
  window: { start: number; end: number };
  /** Current-week spend window. When omitted, the day window is reused. */
  weekWindow?: { start: number; end: number };
  /** 注入的 HTTP 实现（仅供测试，避免触达真实服务）。 */
  fetch?: DeployNewApiFetch;
  /** 请求超时（毫秒，默认 10s）。 */
  timeoutMs?: number;
  /** 翻页每页大小（默认 DEFAULT_PAGE_SIZE）。 */
  pageSize?: number;
  /** 翻页总量上限（默认 DEFAULT_KEY_LIMIT）；到达即停并标 keysTruncated。 */
  pageLimit?: number;
}

// ---------------------------------------------------------------------------
// 容错字段读取 helper（后端字段名/单位以 PRD §12 + 实测为准，归一化层做候选键容错，见 change §9）
// ---------------------------------------------------------------------------

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** 是否为非数组对象（用于区分「有 data 包装」与「无 data 键、root 本身即 map」，见 normalizeGroups 剥 data）。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** 读 number：按候选键依次取，命中第一个有限数；否则返回 fallback。 */
const readNumber = (source: Record<string, unknown>, keys: string[], fallback = 0): number => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return fallback;
};

/** 读可空 number：命中第一个有限数；未命中返回 null（用于「无限额度→null」语义）。 */
const readNullableNumber = (source: Record<string, unknown>, keys: string[]): number | null => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
};

/** 读 string：命中第一个非空字符串；否则 fallback。 */
const readString = (source: Record<string, unknown>, keys: string[], fallback = ""): string => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallback;
};

/** 读 boolean：命中第一个 boolean；数字 1/0 与字符串 "true"/"false" 也容错；否则 fallback。 */
const readBoolean = (source: Record<string, unknown>, keys: string[], fallback = false): boolean => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
      if (value.toLowerCase() === "true") return true;
      if (value.toLowerCase() === "false") return false;
    }
  }
  return fallback;
};

/** 把后端列表响应解包成数组：兼容裸数组、`{data:[...]}`、`{data:{items:[...]}}`、`{items:[...]}`、`{records:[...]}`。 */
const unwrapList = (payload: unknown): unknown[] => {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (Array.isArray(root.data)) return root.data;
  if (Array.isArray(root.items)) return root.items;
  if (Array.isArray(root.records)) return root.records;
  const data = asRecord(root.data);
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.records)) return data.records;
  return [];
};

/** 模型限制归一化：兼容字符串（逗号分隔）、数组、缺失。 */
const readModelLimits = (source: Record<string, unknown>): string[] => {
  const value = source.model_limits ?? source.models ?? source.model_limit;
  if (Array.isArray(value)) return value.filter((m): m is string => typeof m === "string" && m.length > 0);
  if (typeof value === "string") {
    return value
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
  }
  return [];
};

/** Unix 秒（或毫秒）时间戳 → ISO 串；-1/0/缺失 → undefined（-1=不过期、0=未访问）。 */
const epochToIso = (value: number | null): string | undefined => {
  if (value === null || value <= 0) return undefined;
  // new-api 时间戳为 Unix 秒；> 1e12 视为毫秒。
  const ms = value > 1_000_000_000_000 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** 两维 status 均 unknown 的 health 占位（本片不在线探测，探测属 defer 003；见 ReadKeySnapshot 注）。 */
const placeholderHealth = (tokenId: string): TokenHealth => ({
  keyValidity: {
    dimension: "key-validity",
    tokenId,
    status: "unknown",
    message: "尚未检测有效性",
  },
  groupRequest: {
    dimension: "group-real-request",
    tokenId,
    groupId: "",
    status: "unknown",
    model: "",
    message: "尚未检测真实请求",
  },
});

// ---------------------------------------------------------------------------
// G1 — 账户余额概要归一化（`/api/user/self` → AccountBalanceSummary）
// ---------------------------------------------------------------------------

/**
 * 把 `/api/user/self` 原始 JSON 归一化为账户余额概要（spec §3.3 行为 5 / change TODO-G1）。
 * 额度按 quota.ts 单位换算成「钱」（500000≙$1）；`unlimited_quota` → remainingUsd=null。
 * 后端字段名以 PRD §12 + 实测为准，做候选键容错（remain: `quota`/`remain_quota`；used: `used_quota`）。
 * 兼容响应被 `{data:{...}}` 包裹的形态。
 */
export const normalizeBalance = (raw: unknown): AccountBalanceSummary => {
  const root = asRecord(raw);
  // 用户信息可能在顶层或 data 内。
  const self = Object.keys(asRecord(root.data)).length > 0 ? asRecord(root.data) : root;

  const unlimitedQuota = readBoolean(self, ["unlimited_quota"], false);
  const usedQuota = readNumber(self, ["used_quota", "usedQuota"], 0);
  const remainQuota = unlimitedQuota ? null : readNullableNumber(self, ["remain_quota", "quota", "remainQuota"]);
  const requestCount = readNumber(self, ["request_count", "requestCount"], 0);
  const currentGroup = readString(self, ["group", "current_group"], "default");
  const quotaPerUnit = DEFAULT_QUOTA_PER_UNIT;

  return {
    currentGroup,
    usedQuota,
    remainQuota,
    requestCount,
    unlimitedQuota,
    quotaPerUnit,
    usedUsd: quotaUnitsToUsd(usedQuota, quotaPerUnit),
    remainingUsd: remainQuota === null ? null : quotaUnitsToUsd(remainQuota, quotaPerUnit),
  };
};

// ---------------------------------------------------------------------------
// G2 — Key 列表归一化（`/api/token/` → ReadKeySnapshot[] 读路径子集）
// ---------------------------------------------------------------------------

/**
 * 把单条 token 归一化为 ReadKeySnapshot（spec §3.3 行为 3 / change TODO-G2 + REFINEMENTS P2-3）。
 * - masked key：优先用列表自带的 key 片段（`key`/`token`），**绝不**取完整 Key 来 mask；列表项通常已是 masked。
 *   若片段疑似完整明文（含 `sk-` 且较长）则强制截断为 masked，杜绝完整明文混入快照。
 * - 状态映射取自 token 自身字段（`status`/过期/启用），**不做在线探测**。
 * - 额度按 quota.ts 换算；过期/最近访问时间映射（`expired_time` -1=不过期、`accessed_time` 0=未访问）。
 * - health 用两维 unknown 占位（ReadKeySnapshot），明示非本片职责。
 */
export const normalizeKey = (rawToken: unknown): ReadKeySnapshot => {
  const token = asRecord(rawToken);
  const id = readString(token, ["id"], String(token.id ?? ""));
  const name = readString(token, ["name"], "");
  const groupId = readString(token, ["group"], "");

  const unlimitedQuota = readBoolean(token, ["unlimited_quota"], false);
  const usedQuota = readNumber(token, ["used_quota"], 0);
  const remainQuota = unlimitedQuota ? null : readNullableNumber(token, ["remain_quota"]);
  const expiredTime = readNullableNumber(token, ["expired_time"]);
  const accessedTime = readNullableNumber(token, ["accessed_time", "accessed_at"]);

  const usage: UsageSnapshot = {
    usedTokens: usedQuota,
    totalTokens: unlimitedQuota || remainQuota === null ? null : usedQuota + remainQuota,
    usedToday: 0,
    usedQuota,
    remainQuota,
    unlimitedQuota,
    quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  };

  return {
    id,
    name,
    maskedKey: maskKeyFragment(token),
    groupId,
    usage,
    modelLimits: readModelLimits(token),
    expiresAt: epochToIso(expiredTime),
    lastAccessAt: epochToIso(accessedTime),
    health: placeholderHealth(id),
  };
};

/** 一个片段是否已是 masked 形态（含省略号或圆点掩码）——已 masked 则原样保留。 */
const looksMasked = (fragment: string): boolean => /\.{2,}|[•*]/.test(fragment);

/**
 * 构造 masked key 片段（绝不含完整明文）。
 * 后端 `/api/token/` 列表项通常给 masked 片段（含 `...`/`••` 掩码）；本函数对其再加一层保险——
 * 若片段**不含**任何掩码标记（`...`/`•`/`*`）且足够长（以 `sk-` 起、总长 > 16），视为疑似完整明文，
 * 强制只保留 `sk-••••` + 尾 4 位，杜绝完整 Key 混入快照/日志。已是 masked 的片段原样返回。
 */
export const maskKeyFragment = (token: Record<string, unknown>): string => {
  const fragment = readString(token, ["key", "token"], "");
  if (fragment.length === 0) return "sk-••••";
  if (looksMasked(fragment)) return fragment;
  // 不含掩码标记且较长 → 疑似完整明文 → 强制 masked。
  if (fragment.startsWith("sk-") && fragment.length > 16) {
    return `sk-••••${fragment.slice(-4)}`;
  }
  return fragment;
};

// ---------------------------------------------------------------------------
// G3 — 今日消耗归一化 + 决策 2 分维度降级
// ---------------------------------------------------------------------------

/** 单个小时桶归一化（容错桶字段名：ts=`created_at`/`timestamp`/`time`；quota；token_used；count）。 */
const normalizeBucket = (rawBucket: unknown, quotaPerUnit: number): SpendBucket => {
  const bucket = asRecord(rawBucket);
  const quota = readNumber(bucket, ["quota"], 0);
  return {
    timestamp: readNumber(bucket, ["created_at", "timestamp", "time", "hour"], 0),
    quota,
    quotaUsd: quotaUnitsToUsd(quota, quotaPerUnit),
    tokenUsed: readNumber(bucket, ["token_used", "tokens", "token"], 0),
    count: readNumber(bucket, ["count", "request_count"], 0),
  };
};

/**
 * 今日消耗归一化 + 决策 2 分维度降级（change TODO-G3 + REFINEMENTS P1-2）。
 *
 * @param dataSelf  `/api/data/self` 结果（桶级时序主源）；不可用时传 null（rejection/缺数据均映射为 null）。
 * @param logStat   `/api/log/self/stat` 结果（窗口 quota 合计佐证）；不可用时传 null。
 *
 * 钱维度：data/self 桶 quota 合计为主；data/self 无桶时回落 log/self/stat 的 `data.quota`；两源皆无 → no-data。
 * token 维度：仅 data/self 桶 token_used；data/self 无桶即 no-data（不回落、不伪造 0）。
 */
export const normalizeSpend = (dataSelf: unknown, logStat: unknown): SpendReadout => {
  const quotaPerUnit = DEFAULT_QUOTA_PER_UNIT;

  const rawBuckets = dataSelf === null ? [] : unwrapList(dataSelf);
  const buckets = rawBuckets.map((b) => normalizeBucket(b, quotaPerUnit));
  const hasBuckets = buckets.length > 0;

  // log/self/stat 的窗口合计：`data.quota`（兼容顶层 quota）。null=端点不可用或无字段。
  const logWindowQuota = readLogWindowQuota(logStat);
  // 桶 quota 合计（回落用）。
  const bucketQuotaSum = hasBuckets ? buckets.reduce((sum, b) => sum + b.quota, 0) : null;

  // 钱维度：log 合计为主源、桶合计为回落。
  const money = normalizeMoney(logWindowQuota, bucketQuotaSum, quotaPerUnit);
  // token 维度：仅看桶（data/self）。
  const token: SpendTokenReadout = hasBuckets
    ? { availability: "available" }
    : { availability: "no-data", note: SPEND_NO_DATA_NOTE };

  return { buckets, money, token, quotaPerUnit };
};

/** 钱维度装配：log 合计优先（source=log-stat），否则桶合计回落（source=buckets），都无 → no-data。 */
const normalizeMoney = (
  logWindowQuota: number | null,
  bucketQuotaSum: number | null,
  quotaPerUnit: number,
): SpendMoneyReadout => {
  if (logWindowQuota !== null) {
    return {
      availability: "available",
      windowQuota: logWindowQuota,
      windowQuotaUsd: quotaUnitsToUsd(logWindowQuota, quotaPerUnit),
      source: "log-stat",
    };
  }
  if (bucketQuotaSum !== null) {
    return {
      availability: "available",
      windowQuota: bucketQuotaSum,
      windowQuotaUsd: quotaUnitsToUsd(bucketQuotaSum, quotaPerUnit),
      source: "buckets",
    };
  }
  return {
    availability: "no-data",
    windowQuota: null,
    windowQuotaUsd: null,
    source: "none",
    note: SPEND_NO_DATA_NOTE,
  };
};

/** 从 `/api/log/self/stat` 读窗口 quota 合计（`data.quota`，兼容顶层 `quota`）；不可用/缺字段 → null。 */
const readLogWindowQuota = (logStat: unknown): number | null => {
  if (logStat === null) return null;
  const root = asRecord(logStat);
  const data = asRecord(root.data);
  const fromData = readNullableNumber(data, ["quota"]);
  if (fromData !== null) return fromData;
  return readNullableNumber(root, ["quota"]);
};

// ---------------------------------------------------------------------------
// G4 — 分组归一化（`/api/user/self/groups` → GroupSnapshot[]）
// ---------------------------------------------------------------------------

/**
 * 把 `/api/user/self/groups` 原始 JSON 归一化为分组列表（change 004-real-group-read · §3.A.1）。
 *
 * 后端契约（已核 deploy-newapi/controller/group.go:26-52）：响应
 *   `{success, message, data: { "<组名>": {ratio:<number|"自动">, desc:"<描述>"} }}`——
 *   `data` 是以组名为 key 的 map，仅含该用户 usable 分组；`auto` 组 ratio 恒填字符串 `"自动"`（:43）。
 *
 * 逐项映射裁定：
 *   - `id` = `label` = 组名（map 的 key）。
 *   - `desc` = 项的 `desc`（人类描述；缺失则省略）。**desc→desc**（非 routeHint）。
 *   - `routeHint` = `""`：后端不给路由路径，real 组留空串（真源属切片 B/C，绝不把人类描述塞进路由位）。
 *   - `ratio`：有限数字 → `number`；字符串 `"自动"` **或** 组名 == `auto` → `"auto"`；其余异常 → `"unknown"`。
 *   - `modelFamilies` = `[]`、`models` = `[]`（本片不可得；留切片 C `/api/pricing` 填）。
 *   - `status` = `"unknown"`（本片不探测；真实健康留切片 B——不沿用 mock 健康）。
 *   - 顺序：按后端 map 键序产出（不另排序）。
 *   - 入参 `null`（端点降级）或非 map 形态（异常）→ `[]`；优先剥 `root.data`（与 normalizeBalance 范式一致）。
 */
export const normalizeGroups = (raw: unknown): GroupSnapshot[] => {
  if (!isRecord(raw)) return [];
  const root = raw;
  // 响应包装：优先剥 root.data 取 map（{success,message,data:<map>}）；无 data 包装则取 root 自身为 map。
  if (Object.prototype.hasOwnProperty.call(root, "data") && !isRecord(root.data)) return [];
  const map = isRecord(root.data) ? root.data : root;

  return Object.entries(map).map(([groupName, rawEntry]) => {
    const entry = asRecord(rawEntry);
    const desc = readString(entry, ["desc"], "");
    return {
      id: groupName,
      label: groupName,
      desc: desc.length > 0 ? desc : undefined,
      routeHint: "",
      ratio: normalizeGroupRatio(entry.ratio, groupName),
      modelFamilies: [],
      models: [],
      status: "unknown",
    } satisfies GroupSnapshot;
  });
};

/**
 * 分组倍率三态归一化（change 004 · §3.A.1）。
 * 有限数字 → number；字符串 `"自动"`（真实路径，后端对 auto 组恒填）或组名 == `auto`（防御路径）→ `"auto"`；
 * 其余（缺失 / 非数字非「自动」字符串 / null）→ `"unknown"`（诚实标未知，不臆造数字）。
 */
const normalizeGroupRatio = (rawRatio: unknown, groupName: string): number | "auto" | "unknown" => {
  if (typeof rawRatio === "number" && Number.isFinite(rawRatio)) return rawRatio;
  if (rawRatio === "自动" || groupName === "auto") return "auto";
  return "unknown";
};

// ---------------------------------------------------------------------------
// G5 — pricing 归一化 + ⋈groups 合并（`/api/pricing` → 填 GroupSnapshot.models/modelFamilies）
//      change 006-pricing-read · §3.A.1 / TODO-S2·S3
// ---------------------------------------------------------------------------

/**
 * 单条 pricing 模型归一化产物（`normalizePricing` 内部中间形状，**不入 models.ts**——非对外域模型）。
 * 对照后端 `model/pricing.go` 的 `Pricing` struct json tag：`model_name`/`model_ratio`/`enable_groups`（复数）/
 * `vendor_id`（omitempty，Go 零值 0 时省略）/`owner_by`。
 */
interface NormalizedPricingModel {
  /** 模型 id（后端 `model_name`，pricing 数组天然主键）。 */
  modelName: string;
  /** 每模型倍率（后端 `model_ratio`；slice 002 `RatioSample.perModel` 原料，本片不消费、解出备用）。 */
  modelRatio: number;
  /** 该模型可用组列表（后端 `enable_groups`，复数；含 `"all"` = 所有 usable 组适用）。 */
  enableGroups: string[];
  /** 模型族归属 id（后端 `vendor_id`；缺 / 0 = 未配供应商，合并时走 owner_by 回落）。 */
  vendorId: number | null;
  /** 备选族名（后端 `owner_by`；vendor 缺时回落）。 */
  ownerBy: string;
}

/**
 * pricing 归一化中间结构（change 006 · TODO-S2）。剥**顶层** `data`/`vendors`/`group_ratio` 三键产出。
 * 端点降级（入参 null）/ 非对象 → 空结构（空 data / 空 vendors map / 空 group_ratio）。
 */
export interface NormalizedPricing {
  /** 模型定价列表（后端顶层 `data`，已按 usableGroup 过滤）。 */
  data: NormalizedPricingModel[];
  /** 供应商 id→name 映射（后端顶层 `vendors`，模型族 id→族名源）。 */
  vendors: Map<number, string>;
  /** 组级数值倍率（后端顶层 `group_ratio`，已删非 usable 组）；**仅作 self/groups 缺组时次源回落**。 */
  groupRatio: Record<string, number>;
}

/** 空 pricing 结构（端点降级 / 异常入参 → 合并退化到 004 行为：models/families 保入参原值、ratio 不变）。 */
const emptyPricing = (): NormalizedPricing => ({ data: [], vendors: new Map(), groupRatio: {} });

/** 读字符串数组：逐元素过滤非空字符串；非数组 → []。 */
const readStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
};

/**
 * 把 `/api/pricing` 响应归一化为 `NormalizedPricing`（change 006 · TODO-S2 · §3.A.1）。
 *
 * **解包裁定（最易踩坑）**：`data`/`vendors`/`group_ratio` 都是 `root.<key>`（**顶层平级键**，实证
 * pricing.go:67-76）——**绝不**像 `normalizeBalance`/`normalizeGroups` 那样剥 `root.data` 当 map
 * （pricing 的 `data` 是数组载荷本身，剥错会把 `Pricing[]` 当 wrapper）。`success:false` 业务失败由
 * `managementRequest` 已拦（抛分类错误、不进归一化）。入参 `null`（端点降级）/ 非对象 → 空结构。
 *
 * 逐项容错：`data` 取数组、逐项读 `model_name`（缺空串 → **跳过该项**，避免空 id 模型）/ `model_ratio`（缺 0）/
 * `enable_groups`（复数，数组 → string[]，缺 []）/ `vendor_id`（有限数 → number、缺/0 → null 走 owner_by 回落）/
 * `owner_by`（缺空串）；`vendors` 建 `Map<id,name>`（缺 id / 缺 name 项跳过）；`group_ratio` 逐值 readNumber 过滤非数值。
 */
export const normalizePricing = (raw: unknown): NormalizedPricing => {
  if (!isRecord(raw)) return emptyPricing();
  const root = raw;

  // data：顶层数组（非数组 → []）；逐项容错。跳过空 model_name 项。
  const rawData = Array.isArray(root.data) ? root.data : [];
  const data: NormalizedPricingModel[] = [];
  for (const rawModel of rawData) {
    const model = asRecord(rawModel);
    const modelName = readString(model, ["model_name"], "");
    if (modelName.length === 0) continue; // 空 id 模型跳过（不臆造）。
    // vendor_id：有限数 → number（含 0 视为「未配供应商」由 merge 侧走 owner_by 回落，故 0 也存原值）；
    // 缺失/非数 → null。注意后端 omitempty 在 vendor_id===0 时省略键，readNullableNumber 命不中 → null。
    const vendorIdRaw = readNullableNumber(model, ["vendor_id"]);
    data.push({
      modelName,
      modelRatio: readNumber(model, ["model_ratio"], 0),
      enableGroups: readStringArray(model.enable_groups),
      vendorId: vendorIdRaw,
      ownerBy: readString(model, ["owner_by"], ""),
    });
  }

  // vendors：顶层数组 → Map<id,name>（缺 id / 缺 name 项跳过）。
  const vendors = new Map<number, string>();
  const rawVendors = Array.isArray(root.vendors) ? root.vendors : [];
  for (const rawVendor of rawVendors) {
    const vendor = asRecord(rawVendor);
    const id = readNullableNumber(vendor, ["id"]);
    const name = readString(vendor, ["name"], "");
    if (id === null || name.length === 0) continue;
    vendors.set(id, name);
  }

  // group_ratio：顶层 map {组名:number}（逐值过滤非有限数）。
  const groupRatio: Record<string, number> = {};
  const rawGroupRatio = asRecord(root.group_ratio);
  for (const [groupName, rawValue] of Object.entries(rawGroupRatio)) {
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      groupRatio[groupName] = rawValue;
    }
  }

  return { data, vendors, groupRatio };
};

/**
 * pricing ⋈ groups 合并（change 006 · TODO-S3 · §3.A.1）：对每组 G 产填实副本。
 *
 *  - `models` = `pricing.data` 中 `enable_groups.includes("all")` **或** `enable_groups.includes(G.id)` 的
 *    `model_name`，**去重 + 按 data 顺序**（复用后端 `filterPricingByUsableGroups:22` 的 `"all"` 语义——
 *    **先判 `"all"`**、再判 includes(G.id)；二者任一命中即收）。
 *  - `modelFamilies` = 上述 models 各自 `vendor_id`→`pricing.vendors` 取 name，**去重**；`vendor_id` 缺 / 为 0
 *    （omitempty 缺省）→ 回落该模型 `owner_by`；二者都无 → 该模型**不计入族**（诚实不计，不造 "unknown" 族）。
 *  - `ratio`（组级）**不动**——保 `normalizeGroups`（self/groups）产出值。**仅当** `G.ratio === "unknown"`
 *    （self/groups 未给该组有效倍率）**且** `group_ratio` 含该组有限数 → 回落为该数（次源）。self/groups 已给
 *    有效 `number` 或 `"auto"` → **绝不**被 pricing 覆盖（spec §3.3 行为 4 硬约束）。
 *  - `desc`/`label`/`id`/`routeHint`/`status` **不动**（保 `normalizeGroups` 产出）。
 *  - 入参 `pricing` 为空结构（端点降级 / 空）→ 每组 `models`/`modelFamilies` 保入参原值（004 路径下即 `[]`）、
 *    `ratio` 不变——即**降级到 004 行为**。
 */
export const mergePricingIntoGroups = (
  groups: GroupSnapshot[],
  pricing: NormalizedPricing,
): GroupSnapshot[] =>
  groups.map((group) => {
    const models: string[] = [];
    const modelFamilies: string[] = [];
    const seenModels = new Set<string>();
    const seenFamilies = new Set<string>();

    for (const model of pricing.data) {
      // "all" 先判（所有 usable 组适用）、再判 includes(G.id)——与后端 filterPricingByUsableGroups 同序。
      const appliesToGroup =
        model.enableGroups.includes("all") || model.enableGroups.includes(group.id);
      if (!appliesToGroup) continue;

      if (!seenModels.has(model.modelName)) {
        seenModels.add(model.modelName);
        models.push(model.modelName);
      }

      // 模型族回落链：vendor_id⋈vendors（缺/0 视为未配供应商）→ owner_by → 都无则不计入。
      const family = resolveModelFamily(model, pricing.vendors);
      if (family !== null && !seenFamilies.has(family)) {
        seenFamilies.add(family);
        modelFamilies.push(family);
      }
    }

    return {
      ...group,
      models,
      modelFamilies,
      ratio: resolveMergedRatio(group, pricing.groupRatio),
    } satisfies GroupSnapshot;
  });

/**
 * 解析单模型的 modelFamily（vendor 三态回落链）：
 *   ① `vendorId` 非 null 且非 0、`vendors` 命中 → 取 name；
 *   ② 否则回落 `ownerBy`（非空）；
 *   ③ 二者都无 → `null`（不计入族，**不造 "unknown" 族**）。
 * 视 `vendorId===0` 为「未配供应商」（omitempty 缺省 Go 零值）→ 走 owner_by 回落，绝不当 vendor-0 假族。
 */
const resolveModelFamily = (
  model: NormalizedPricingModel,
  vendors: Map<number, string>,
): string | null => {
  if (model.vendorId !== null && model.vendorId !== 0) {
    const name = vendors.get(model.vendorId);
    if (name !== undefined && name.length > 0) return name;
  }
  if (model.ownerBy.length > 0) return model.ownerBy;
  return null;
};

/**
 * 组级 ratio 合并（**self/groups 为准硬约束**）：仅当 `group.ratio === "unknown"`（self/groups 未给有效倍率）
 * 且 `groupRatio` 含该组有限数 → 用 group_ratio 次源回落补全；否则保 self/groups 原值（含 number / "auto" /
 * 无回落源的 "unknown"）。**绝不**用 pricing 覆盖 self/groups 已给的有效 number / "auto"。
 */
const resolveMergedRatio = (
  group: GroupSnapshot,
  groupRatio: Record<string, number>,
): number | "auto" | "unknown" => {
  if (group.ratio === "unknown") {
    const fallback = groupRatio[group.id];
    if (typeof fallback === "number" && Number.isFinite(fallback)) return fallback;
  }
  return group.ratio;
};

// ---------------------------------------------------------------------------
// S3 — Token 列表翻页取全（设页大小与总量上限）
// ---------------------------------------------------------------------------

interface PagedKeysResult {
  keys: ReadKeySnapshot[];
  truncated: boolean;
}

/**
 * 翻页取全 token 列表（change TODO-S3）：按 pageSize 逐页拉，累计到 pageLimit 即停并标 truncated。
 * 终止条件：某页返回少于 pageSize（最后一页）、或累计达上限、或返回空页。0-based 页号（`p`/`page_size`，PRD §12）。
 * 受控串行翻页（无依赖但需逐页判断是否还有下一页），避免一次拉爆 / 死循环。
 */
const fetchAllKeys = async (
  client: DeployNewApiClient,
  pageSize: number,
  pageLimit: number,
): Promise<PagedKeysResult> => {
  const keys: ReadKeySnapshot[] = [];
  let page = 0;
  // 上限保护：最多翻 (pageLimit/pageSize) 向上取整 + 1 页，杜绝后端异常分页导致死循环。
  const maxPages = Math.ceil(pageLimit / pageSize) + 1;

  for (let i = 0; i < maxPages; i += 1) {
    const payload = await client.listTokens({ page, pageSize });
    const rows = unwrapList(payload);
    if (rows.length === 0) break;

    for (const row of rows) {
      if (keys.length >= pageLimit) {
        return { keys, truncated: true };
      }
      keys.push(normalizeKey(row));
    }

    // 最后一页（不足一页）→ 取全完成。
    if (rows.length < pageSize) break;
    page += 1;
  }

  // 恰好拉满上限且可能还有更多 → 标截断（保守）。
  return { keys, truncated: keys.length >= pageLimit };
};

// ---------------------------------------------------------------------------
// S2 — 读快照组合器入口（并行打端点 + 入口内 resolve token + 装配）
// ---------------------------------------------------------------------------

/**
 * 读快照组合器入口（change TODO-S2 · 决策 1/2/3 落点）。
 *
 * 流程：入口内 resolve token（决策 3，明文仅局部）→ 构造 client →
 *   **并行**打 getSelf / listTokens(翻页) / getDataSelf(day/week) / getLogStat(day) / listGroups / getPricing →
 *   归一化（G1/G2/G3/G4/G5）+ 决策 2 分维度降级 → 装配 ToolReadSnapshot 返回（分组经 G5 填 models/families）。
 *
 * 严格性分层：
 *   - 余额（getSelf）+ Key 列表（listTokens）为**承重读出**——失败按 8-kind 分类**抛出**（快照无此二者不成立，TODO-S2 AC）。
 *   - 今日消耗（getDataSelf/getLogStat）+ 分组（listGroups，change 004）+ pricing（getPricing，change 006）为
 *     **降级能力读出**——任一 rejection/空数据**降级**该维度而非整快照失败（today 消耗→no-data；分组→`groups=[]`；
 *     pricing→各组 models/modelFamilies 退 `[]`、组级 ratio 不变），承重读出仍只有 getSelf + listTokens。
 */
export const loadToolReadSnapshot = async (input: ReadSnapshotInput): Promise<ToolReadSnapshot> => {
  const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageLimit = input.pageLimit ?? DEFAULT_KEY_LIMIT;
  const timeWindow: TimeWindowSeconds = {
    startTimestamp: input.window.start,
    endTimestamp: input.window.end,
  };
  const weekTimeWindow: TimeWindowSeconds = {
    startTimestamp: input.weekWindow?.start ?? input.window.start,
    endTimestamp: input.weekWindow?.end ?? input.window.end,
  };

  // 决策 3：入口内 resolve 一次，token 明文仅作局部变量。
  const accessToken = await input.resolveSecret(input.server.accessTokenRef);

  const client = new DeployNewApiClient({
    server: input.server,
    accessToken,
    fetch: input.fetch,
    timeoutMs: input.timeoutMs,
  });

  // 读端点**并行起飞**（无依赖，spec §4.1）。承重二者用 Promise；降级读各自 catch→null。
  const balancePromise = client.getSelf();
  const keysPromise = fetchAllKeys(client, pageSize, pageLimit);
  const dataSelfPromise = client.getDataSelf(timeWindow).catch(() => null);
  const weekDataSelfPromise =
    weekTimeWindow.startTimestamp === timeWindow.startTimestamp &&
    weekTimeWindow.endTimestamp === timeWindow.endTimestamp
      ? dataSelfPromise
      : client.getDataSelf(weekTimeWindow).catch(() => null);
  const logStatPromise = client.getLogStat(timeWindow).catch(() => null);
  // change 004：分组为降级能力读出——rejection/空数据 → normalizeGroups(null) → []，不拖垮承重读。
  const groupsPromise = client.listGroups().catch(() => null);
  // change 006：pricing 为降级能力读出——rejection/空数据 → normalizePricing(null) → 空结构 →
  // mergePricingIntoGroups 退化为「models/families 保 []、组级 ratio 不变」（同今日消耗/分组同级降级）。
  const pricingPromise = client.getPricing().catch(() => null);

  // 承重读出：失败按 8-kind 分类抛出（DeployNewApiClientError，已脱敏）。
  const [balanceRaw, pagedKeys] = await Promise.all([balancePromise, keysPromise]);
  // 降级读出：等待 settled 值（rejection 已被 catch 成 null）。
  const [dataSelf, weekDataSelf, logStat, groupsRaw, pricingRaw] = await Promise.all([
    dataSelfPromise,
    weekDataSelfPromise,
    logStatPromise,
    groupsPromise,
    pricingPromise,
  ]);

  return {
    server: { id: input.server.id, baseUrl: input.server.baseUrl, userId: input.server.userId },
    balance: normalizeBalance(balanceRaw),
    keys: pagedKeys.keys,
    spend: normalizeSpend(dataSelf, logStat),
    weekSpend: normalizeSpend(weekDataSelf, null),
    // change 006：normalizeGroups 产组级骨架 → mergePricingIntoGroups 填 models/families（组级 ratio 不覆盖）。
    groups: mergePricingIntoGroups(normalizeGroups(groupsRaw), normalizePricing(pricingRaw)),
    keysTruncated: pagedKeys.truncated,
    fetchedAt: new Date().toISOString(),
  };
};
