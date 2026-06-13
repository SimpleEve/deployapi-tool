import type {
  GroupConnectivityStatus,
  GroupSnapshot,
  KeyValidityStatus,
  ProbeAttribution,
  ProbeDim1Result,
  ProbeDim2Result,
  ProbeResult,
  RatioChangeDetection,
  RatioChangeEvent,
  RatioSample,
} from "./models";
import type {
  KeyValidityResult,
  RelayConnectivityResult,
  RelayTestOptions,
} from "./deployNewApiClient";
import type { NormalizedPricing } from "./deployNewApiSnapshot";

/**
 * group-monitor 无状态领域服务（change 001-bootstrap-dual-probe，slice B）。
 *
 * 落地 spec §3.3 行为 5 的双维探测执行 + 归因 + ProbeResult 产出：dim1（`/v1/models` 验探针 key
 * 有效性，免费）过**才** dim2（`/v1/chat/completions` 验真实连通，耗额度）；五态归因
 * （healthy / probe-key-invalid / probe-failed / group-route-down / unprobeable；
 * probe-failed 为 fix 2026-06-12 增——dim1 网络/超时类失败不冤判 key）。
 *
 * 纯计算 over newapi-client 已分类原语结果——**不自 parse 裸 HTTP 码/body**（spec §3.4 / 行为 5）；
 * 无状态、无调度（不建定时器/回路，调度归 app-state slice D）；不回填 `groups[].status`（spec §3.4 P1-2）。
 *
 * 探针 key 解析（getTokenKey 现取）归 **caller(app-state)**：caller 先经 newapi-client
 * `resolveProbeKey(tokenId)`（`getTokenKey`+`extractKey`，管理鉴权）reveal 被测 token 完整 key 值，
 * 作 `probeKeyPlaintext` 注入本片原语——**本片只收明文、不碰 reveal/解析/secretRef**。明文**仅 transit**
 * （注入 → newapi-client dim1/dim2 的 Bearer 头）、用毕即弃、**绝不进 ProbeResult/事件/日志**（行为 12）。
 */

/**
 * newapi-client 探测原语句柄（可注入替身）。本片只消费 dim1/dim2 两个分类原语的**结果契约形状**，
 * 不依赖 `DeployNewApiClient` 具体类——单测以 fake 句柄替身、零真实耗额度。
 * 函数签名锚定 newapi-client `005-real-dual-probe`：
 *   - dim1 = `testKeyValidity(keyValue, opts?)` → `KeyValidityResult`（`/v1/models`，Bearer=key 值）。
 *   - dim2 = `testGroupConnectivity(keyValue, group, model, opts?)` → `RelayConnectivityResult`（`/v1/chat/completions`）。
 */
export interface ProbeClientHandle {
  testKeyValidity: (
    keyValue: string,
    options?: { timeoutMs?: number; headers?: Record<string, string> },
  ) => Promise<KeyValidityResult>;
  testGroupConnectivity: (
    apiKey: string,
    group: string | undefined,
    model: string,
    options?: RelayTestOptions,
  ) => Promise<RelayConnectivityResult>;
}

/** 注入时钟 + id 生成器（spec §3.3 行为 11 确定性；遵 app-state §3.3 第 13 条 id 契约）。 */
export interface ProbeDeterminismDeps {
  /** 注入时钟，产 `checkedAt`（ISO）。确定性必需。 */
  now: () => Date;
  /**
   * 注入 id 生成器（遵 app-state 第 13 条：单调序号 + now() + 类型前缀）。
   * 本片 `ProbeResult` 形状不含本地新生 id 字段（仅 `groupId`/`probeKeyId` 引用 + 注入 `checkedAt`），
   * 故当前不铸 id；保留入参为契约稳定（app-state 注入、AC-6 可注入）+ 后续若产事件/多 id 时复用。
   */
  idGen?: () => string;
}

/** 探测超时注入（透传给 newapi-client dim1/dim2 原语的 `timeoutMs`）。 */
export interface ProbeTimeouts {
  dim1TimeoutMs?: number;
  dim2TimeoutMs?: number;
}

export interface ProbeGroupConnectivityInput {
  /** 被测分组 id。 */
  groupId: string;
  /**
   * 被测探针 token 的 id 引用（落 `ProbeResult.probeKeyId`，**仅 id、绝不明文**）。
   * 即便 `unprobeable` 也透传该 id（该组本应用的 token id 或空串）。
   */
  probeKeyId: string;
  /**
   * 探针 key 明文值（caller 经 `resolveProbeKey` 现取后注入）。
   * **缺失 / 空串 = 该组无可用 key（无 tokenId 可解析）→ `unprobeable`**（不是「无 secretRef」）。
   * 仅 transit（→ dim1/dim2 Bearer）、用毕即弃、**绝不进产出物/日志**。
   */
  probeKeyPlaintext: string | undefined;
  /** dim2 探测模型（caller 提供；本片不挑模型）。 */
  model: string;
}

/**
 * 双维探测执行原语 + 四态归因决策树（change 001 · TODO-S2 / TODO-G1，spec §3.3 行为 5/6）。
 *
 * 决策树（§2.4 流程图；fix 2026-06-12 ③ 拆双分支防冤判）：
 *   ① caller 没传 `probeKeyPlaintext`（缺失/空串，组无可解析 key）→ `unprobeable`、`dim2=null`、**零 relay**；
 *   ② 调 dim1（`testKeyValidity`），消费 `{valid, errorKind?}`；
 *   ③ `!dim1.valid` 且 errorKind ∈ {auth, permission, quota}（key 被明确拒绝）→ `probe-key-invalid`、
 *      `dim2=null`、**不调 dim2**；其余 errorKind（network/timeout/server/unknown——非 key 之罪）→
 *      `probe-failed`、`dim2=null`（与 `dim1ToKeyValidity` 的「不冤判」口径一致：网络抖动绝不归咎 key）；
 *   ④ dim1 过 → 调 dim2（`testGroupConnectivity`），消费 `{connected, errorKind?}`；
 *   ⑤ `dim2.connected` → `healthy`，否则 `group-route-down`（按 errorKind 细分透传）。
 *
 * 判据**一律消费 newapi-client 已分类结果**，不自 parse 裸 HTTP 码/body（spec §3.4 / AC-10）。
 * 产出 `ProbeResult`（`checkedAt=now()`、`latencyMs`=端到端、`message` 已脱敏零明文）。
 * `probeKeyPlaintext` 仅 transit、用毕即弃、绝不进产出物（AC-7）。
 */
export const probeGroupConnectivity = async (
  input: ProbeGroupConnectivityInput,
  client: ProbeClientHandle,
  deps: ProbeDeterminismDeps,
  timeouts: ProbeTimeouts = {},
): Promise<ProbeResult> => {
  const { groupId, probeKeyId, probeKeyPlaintext, model } = input;
  const startedAt = deps.now().getTime();

  // ① unprobeable 短路：caller 无可解析 key → 不发任何 relay、dim2=null。
  if (probeKeyPlaintext === undefined || probeKeyPlaintext.length === 0) {
    const dim1: ProbeDim1Result = { valid: false, availableModels: [], latencyMs: 0 };
    return finalize(groupId, probeKeyId, "unprobeable", dim1, null, startedAt, deps);
  }

  // ② dim1：/v1/models 探针有效性（Bearer=明文、不带管理头，由 newapi-client 保障）。
  const dim1Raw = await client.testKeyValidity(probeKeyPlaintext, { timeoutMs: timeouts.dim1TimeoutMs });
  const dim1: ProbeDim1Result = {
    valid: dim1Raw.valid,
    availableModels: dim1Raw.availableModels,
    status: dim1Raw.status,
    errorKind: dim1Raw.errorKind,
    latencyMs: dim1Raw.latencyMs,
  };

  // ③ dim1 挂 → 按 errorKind 拆双分支（fix 2026-06-12 防冤判）：key 被明确拒绝（auth/permission/quota）
  //    才归咎 key；网络/超时/服务端等瞬时失败 → probe-failed（无法判定，不冤枉 key）。两分支都不执行 dim2。
  if (!dim1.valid) {
    const attribution: ProbeAttribution = isKeyRejectionKind(dim1.errorKind)
      ? "probe-key-invalid"
      : "probe-failed";
    return finalize(groupId, probeKeyId, attribution, dim1, null, startedAt, deps);
  }

  // ④ dim1 过 → dim2：/v1/chat/completions 最小体（含 temperature:0，由 newapi-client 构造；本片传 model/prompt）。
  const dim2Raw = await client.testGroupConnectivity(probeKeyPlaintext, groupId, model, {
    timeoutMs: timeouts.dim2TimeoutMs,
  });
  const dim2: ProbeDim2Result = {
    connected: dim2Raw.connected,
    model: dim2Raw.model,
    status: dim2Raw.status,
    errorKind: dim2Raw.errorKind,
    latencyMs: dim2Raw.latencyMs,
  };

  // ⑤ dim2 通 → healthy；否则 group-route-down（非归咎探针 key）。
  const attribution: ProbeAttribution = dim2.connected ? "healthy" : "group-route-down";
  return finalize(groupId, probeKeyId, attribution, dim1, dim2, startedAt, deps);
};

/**
 * 装配 ProbeResult（注入 now() 产 checkedAt + 端到端延迟 + 脱敏 message）。
 * `message` 只含归因类别 + 可选 HTTP 状态 + 延迟，**零明文 key 片段**（AC-7）。
 */
const finalize = (
  groupId: string,
  probeKeyId: string,
  attribution: ProbeAttribution,
  dim1: ProbeDim1Result,
  dim2: ProbeDim2Result | null,
  startedAt: number,
  deps: ProbeDeterminismDeps,
): ProbeResult => {
  const checkedAtDate = deps.now();
  return {
    groupId,
    probeKeyId,
    attribution,
    dim1,
    dim2,
    checkedAt: checkedAtDate.toISOString(),
    latencyMs: Math.max(0, checkedAtDate.getTime() - startedAt),
    message: probeMessage(attribution, dim1, dim2),
  };
};

/**
 * key 被「明确拒绝」的 errorKind 集（fix 2026-06-12）：auth/permission（401/403 拒鉴权）、quota（额度耗尽）
 * 是 key 本身的问题 → 归因 `probe-key-invalid`；network/timeout/server/unknown 等是探测通道的问题
 * （key 可能完全有效）→ 归因 `probe-failed`（与 `dim1ToKeyValidity` 的不冤判口径同源）。
 */
const KEY_REJECTION_KINDS: ReadonlySet<string> = new Set(["auth", "permission", "quota"]);
const isKeyRejectionKind = (errorKind: string | undefined): boolean =>
  errorKind !== undefined && KEY_REJECTION_KINDS.has(errorKind);

/** 已脱敏归因摘要（零凭据片段）。 */
const probeMessage = (
  attribution: ProbeAttribution,
  dim1: ProbeDim1Result,
  dim2: ProbeDim2Result | null,
): string => {
  switch (attribution) {
    case "healthy":
      return `分组连通正常（HTTP ${dim2?.status ?? "?"}，${dim2?.latencyMs ?? 0}ms）。`;
    case "probe-key-invalid":
      return `探针 key 无效（${dim1.errorKind ?? "unknown"}），未继续检测分组真实请求。`;
    case "probe-failed":
      return `探测请求失败（${dim1.errorKind ?? "unknown"}，HTTP ${dim1.status ?? "?"}），无法判定探针 key 与分组状态。`;
    case "group-route-down":
      return `分组真实请求不通（${dim2?.errorKind ?? "unknown"}，HTTP ${dim2?.status ?? "?"}）。`;
    case "unprobeable":
      return "该分组没有可用探针 key，尚未检测真实请求。";
  }
};

/**
 * dim1 → `KeyValidityStatus` 映射（change 001 · TODO-S3，§4.5 映射真源）。
 *   - `valid` → `"valid"`；
 *   - `auth`/`permission` → `"disabled"`（401/403 类 key 被拒；过期 vs 禁用 `/v1/models` 无法区分，
 *     统一落 `"disabled"`——**`"expired"` 不被本片产出**，待 token 元数据维度再细分，spec 未要求本片区分）；
 *   - `quota` → `"quota_exceeded"`；
 *   - `network`/`timeout` → `"unknown"`（**不冤判失效**，key 本身可能有效）；
 *   - 其余 kind → `"unknown"`（保守不冤判）。
 */
export const dim1ToKeyValidity = (dim1: ProbeDim1Result): KeyValidityStatus => {
  if (dim1.valid) return "valid";
  switch (dim1.errorKind) {
    case "auth":
    case "permission":
      return "disabled";
    case "quota":
      return "quota_exceeded";
    case "network":
    case "timeout":
      return "unknown";
    default:
      return "unknown";
  }
};

/**
 * dim2 → `GroupConnectivityStatus` 映射（change 001 · TODO-S3，§4.5 映射真源）。
 *   - `connected` → `"ok"`；
 *   - `timeout` → `"timeout"`；
 *   - `model_unavailable` → `"model_unavailable"`；
 *   - 其余 errorKind（`network`/`server`/`quota`/`auth`/`permission`/`unknown`/…）→ `"blocked"`（组路由/上游不通）。
 */
export const dim2ToGroupConnectivity = (dim2: ProbeDim2Result): GroupConnectivityStatus => {
  if (dim2.connected) return "ok";
  switch (dim2.errorKind) {
    case "timeout":
      return "timeout";
    case "model_unavailable":
      return "model_unavailable";
    default:
      return "blocked";
  }
};

// ---------------------------------------------------------------------------
// 探针 key 建议求解器（change 003-probe-config-solver · slice D 领域子集，spec §3.3 行为 8）
//
// 两个**纯函数**（无状态、无调度、零 relay、零额度消耗、零 now()/随机、零 state 读写）：
//   - suggestProbeKey：三分支求探针 key 建议（① 当前探针仍挂该组→优先复用；② 否则首次→挂该组实际用
//     key 按 id 字典序确定性挑；③ 空→undefined）+ 探测模型轻量项默认建议（availableModels[0]，空→undefined）。
//   - isDedicatedProbe：从探针归属（GroupWatchConfig 投影）派生「专用探测」角色（some w.probeKeyId===tokenId）。
//
// 配置真源（落 GroupWatchConfig）/ setGroupProbeKey intent / 持久化 / UI 归 app-state（006）+ app-shell（001）。
// 本片只产建议数据 / 派生布尔——零状态、零 intent、零 UI；KeySnapshot **不加 role 字段**（角色纯派生）。
//
// 结构子集口径（§4.1 防漂移锚点）：入参的 currentConfig / groupWatch 只读 `probeKeyId` 一字段，故以
// 结构子集 `{ probeKeyId?: string }` / `Record<string, { probeKeyId?: string }>` 声明——本片**不 import**
// app-state/006 的 `GroupWatchConfig`（`depends_on: 无`），与其完整类型在 `probeKeyId` 上结构兼容（TS 结构子类型），
// 006 落地后传完整 config / `Record<string, GroupWatchConfig>` 不破坏本片签名。
// ---------------------------------------------------------------------------

/**
 * 探针 key 建议求解入参（change 003 · TODO-S1）。
 * 由 caller（app-state setGroupProbeKey）从 `state.keys` filter by `groupId` 投影 `groupKeys`、
 * 从 `GroupWatchConfig` 投影 `currentConfig`、从 `probeResults[groupId].dim1.availableModels` 投影
 * `availableModels` 后传入；本片只消费这些结构子集，不读 state / 不依赖 KeySnapshot 全字段。
 */
export interface ProbeKeySuggestionInput {
  /** 被求解分组 id。 */
  groupId: string;
  /**
   * 挂该组的候选 key（caller 从 `state.keys` filter by `groupId` 投影的 `{ id }[]`，`KeySnapshot.id`）。
   * 本片只消费 `{ id }` 子集——不依赖 `KeySnapshot` 全字段。空数组 = 该组无挂任何 key → unprobeable。
   */
  groupKeys: { id: string }[];
  /**
   * 该组当前探针配置投影（结构子集——只读 `probeKeyId`，与 006 `Pick<GroupWatchConfig,"probeKeyId">`
   * 结构兼容、**不 import** `GroupWatchConfig`）。缺失 / `probeKeyId` 已不在 `groupKeys` → 视作首次。
   */
  currentConfig?: { probeKeyId?: string };
  /** 该组 dim1 可用模型投影（`probeResults[groupId].dim1.availableModels`）；缺失 / 空 → 不建议模型。 */
  availableModels?: string[];
}

/**
 * 探针 key 建议求解产出（change 003 · TODO-S1）。
 * `probeKeyId` 无候选 key → undefined（caller 据此标 `unprobeable`）；`probeModel` 无可用模型 → undefined。
 * 均为 token id / model 字符串引用——**绝不含明文 key 值**。
 */
export interface ProbeKeySuggestion {
  probeKeyId?: string;
  probeModel?: string;
}

/**
 * 探针 key 自动挑选建议 + 探测模型轻量项建议求解（change 003 · TODO-S2，spec §3.3 行为 8 领域子集）。
 *
 * 探针 key（三分支，§2.4 流程图）：
 *   ① `currentConfig.probeKeyId` 非空且仍在 `groupKeys`（`groupKeys.some(k => k.id === ...)`）→ **优先复用**
 *      （被选后「专用探测」角色由 `GroupWatchConfig` 派生、后续复用；即便有字典序更小的 id 也不改挑）；
 *   ② 否则 `groupKeys` 非空 → **首次**：取确定性最小 id（id 字典序 sort 后第一把，挂该组实际用 key，
 *      此时无「专用探测」角色可优先，P1-4 消除「先有角色才挑探针」循环）；
 *   ③ `groupKeys` 空 → `probeKeyId: undefined`（caller 标 unprobeable）。
 *
 * 探测模型：`availableModels` 非空 → `availableModels[0]`（确定性轻量项；真「最便宜」需 pricing 维度
 * 〔每模型 `model_ratio`〕排序、impl-time 实例核实可调，spec §7）；`undefined` / 空 → `probeModel: undefined`。
 *
 * **纯计算、无 `now()` / 无随机、零 relay / 零端点 / 零额度消耗 / 零状态读写**（AC-5/AC-6）。
 * 挑选规则用 id 字典序（非数组顺序）保确定性——重放同输入产出可逐字段断言。
 */
export const suggestProbeKey = (input: ProbeKeySuggestionInput): ProbeKeySuggestion => {
  const { groupKeys, currentConfig, availableModels } = input;

  const probeKeyId = resolveProbeKeyId(groupKeys, currentConfig?.probeKeyId);
  const probeModel =
    availableModels !== undefined && availableModels.length > 0 ? availableModels[0] : undefined;

  const suggestion: ProbeKeySuggestion = {};
  if (probeKeyId !== undefined) suggestion.probeKeyId = probeKeyId;
  if (probeModel !== undefined) suggestion.probeModel = probeModel;
  return suggestion;
};

/**
 * 探针 key 三分支挑选（suggestProbeKey 内核）。
 * ① 当前探针仍挂该组 → 复用；② 否则非空 → 确定性最小 id；③ 空 → undefined。
 */
const resolveProbeKeyId = (
  groupKeys: { id: string }[],
  currentProbeKeyId: string | undefined,
): string | undefined => {
  // ① 优先复用：当前探针非空且仍挂该组（原探针被切走则不复用、回落首次挑选）。
  if (
    currentProbeKeyId !== undefined &&
    groupKeys.some((key) => key.id === currentProbeKeyId)
  ) {
    return currentProbeKeyId;
  }
  // ③ 空 → undefined（caller 标 unprobeable）。
  if (groupKeys.length === 0) return undefined;
  // ② 首次：确定性最小 id（id 字典序，非数组顺序——重放可断言）。
  return [...groupKeys].sort(compareById)[0].id;
};

/** id 字典序比较（确定性挑选规则；不依赖数组顺序 / Object.keys 顺序）。 */
const compareById = (a: { id: string }, b: { id: string }): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * 「专用探测」角色派生（change 003 · TODO-S3，spec §3.2 ADDED + §7 末条）。
 * 从探针归属（`GroupWatchConfig` 投影）派生——`tokenId` 是任一组的 `probeKeyId` 即为「专用探测」角色。
 *
 * 角色是 `GroupWatchConfig` 的**派生投影、非真源**——`KeySnapshot` **不加 `role` 字段**（事实源单一落
 * `GroupWatchConfig`，避免双真源，对齐 keys §7 / spec §7 末条）。供消费侧（KeyTable）渲染角色标签。
 * `groupWatch` 入参以结构子集声明（与 006 `Record<string, GroupWatchConfig>` 在 `probeKeyId` 上结构兼容）。
 * **纯计算、确定性、零副作用**（AC-7）。
 */
export const isDedicatedProbe = (
  tokenId: string,
  groupWatch: Record<string, { probeKeyId?: string }>,
): boolean => Object.values(groupWatch).some((watch) => watch.probeKeyId === tokenId);

// ---------------------------------------------------------------------------
// 倍率回路领域原语（change 002-ratio-loop · slice C，spec §3.3 行为 2/3/4/10/11）
//
// 三个**纯函数**（无状态、无调度、零 relay、零额度消耗）：
//   - normalizeRatioSnapshot：组倍率（self/groups 为准）⋈ perModel（pricing）→ RatioSample[]。
//   - detectRatioChange：vs 历史上一有效采样算方向 + 幅度%（auto/unknown 不可比、基准 0 无可比基准不落 ∞）。
//   - buildRatioChangeEvent：达阈值（default = 任何变化）铸 ratio-change 事件（激活 idGen）；仅 up/down 产事件。
//
// 倍率读出端点 + 合并 default 归 newapi-client（006）；历史 append / on-refresh 捕获 / 入事件流 / 调度归
// app-state（005）；文案归 notifications。本片只产数据 / 事件结构、零文案。
// ---------------------------------------------------------------------------

/**
 * 倍率归一化（change 002 · TODO-S2，spec §3.3 行为 2 领域计算子集）。
 * 对每组产一个 `RatioSample`——组倍率 `ratio = group.ratio`（**直接透传 self/groups 三态、pricing 不覆盖**）；
 * `perModel`（可选）取 `pricing` 中该组适用模型（`enable_groups` 含 `"all"` 或该组 id，与 006
 * `mergePricingIntoGroups` 同序）的 `model_ratio`，keyed by `model_name`；`pricing` 缺失（undefined）/ 该组无
 * 适用模型 → **省略** `perModel`（不补 0 倍率）；`capturedAt = deps.now().toISOString()`。
 *
 * 降级 / 负路径（AC-8 纯函数侧）：空 `groups[]` → 空 `RatioSample[]`（不臆造 0 倍率条目）；`pricing` 缺失 →
 * 仅省略 `perModel`、绝不把缺失模型补 0 倍率。`auto`/`unknown` 倍率原样透传（不在归一化阶段丢弃 / 当数字）。
 * **纯计算、零端点 / 零 relay 调用**（AC-7）。
 */
export const normalizeRatioSnapshot = (
  groups: GroupSnapshot[],
  pricing: NormalizedPricing | undefined,
  deps: ProbeDeterminismDeps,
): RatioSample[] => {
  const capturedAt = deps.now().toISOString();
  return groups.map((group) => {
    const sample: RatioSample = {
      groupId: group.id,
      ratio: group.ratio, // self/groups 为准、pricing 不覆盖。
      capturedAt,
    };
    const perModel = pricing === undefined ? undefined : perModelForGroup(group.id, pricing);
    if (perModel !== undefined) sample.perModel = perModel;
    return sample;
  });
};

/**
 * 取某组适用模型的 `model_ratio` map（keyed by `model_name`），与 006 `mergePricingIntoGroups` 同款
 * `"all"` 优先 + includes(groupId) 判定。该组无适用模型 → 返回 `undefined`（caller 据此省略 `perModel`，
 * 不产空 map、不补 0 倍率）。
 */
const perModelForGroup = (
  groupId: string,
  pricing: NormalizedPricing,
): Record<string, number> | undefined => {
  const perModel: Record<string, number> = {};
  let any = false;
  for (const model of pricing.data) {
    const appliesToGroup =
      model.enableGroups.includes("all") || model.enableGroups.includes(groupId);
    if (!appliesToGroup) continue;
    perModel[model.modelName] = model.modelRatio;
    any = true;
  }
  return any ? perModel : undefined;
};

/**
 * 倍率涨跌 / 变化检测（change 002 · TODO-S3，spec §3.3 行为 3）。基准 = `prev`（历史上一有效采样，即
 * append `curr` 前的末项）。
 *
 *  - `prev` 缺失（首次）→ 方向 `none`、`magnitudePct = null`（仅落 sample、不产变化）。
 *  - 任一侧 `"auto"`/`"unknown"` → **不可比**：方向 `none`、`magnitudePct = null`（不参与涨跌、不把 `"自动"` 当数字）。
 *  - 两侧均有限 number：`curr>prev → "up"` / `< → "down"` / `=== → "none"`，幅度 `((curr-prev)/prev)*100`（round 2 位）。
 *  - `prev===0 && curr!==0`（除数 0）→ 方向按符号 `up`/`down` + `magnitudePct = null`（**无可比基准、不落 ∞**）。
 *  - `prev===0 && curr===0` → `none`、幅度 0。
 *
 * **负路径（AC-8 纯函数侧）**：`curr.ratio==="unknown"`（读不出降级）时返 `none` 系**「不可比」语义而非「值未变」**
 * （`magnitudePct=null`），**不**把读不出的 `unknown` 冒充成与 `prev` 持平的「无变化」。
 * **纯计算、零端点 / 零 relay 调用**（AC-7）。
 */
export const detectRatioChange = (
  prev: RatioSample | undefined,
  curr: RatioSample,
): RatioChangeDetection => {
  const base: Pick<RatioChangeDetection, "groupId" | "oldRatio" | "newRatio"> = {
    groupId: curr.groupId,
    oldRatio: prev === undefined ? curr.ratio : prev.ratio,
    newRatio: curr.ratio,
  };

  // 首次（无历史基准）→ none / null（仅落 sample，不产变化）。
  if (prev === undefined) {
    return { ...base, direction: "none", magnitudePct: null };
  }

  const prevRatio = prev.ratio;
  const currRatio = curr.ratio;

  // 任一侧不可比（auto / unknown）→ none + null（不把 "自动"/读不出当数字）。
  if (!isFiniteNumber(prevRatio) || !isFiniteNumber(currRatio)) {
    return { ...base, direction: "none", magnitudePct: null };
  }

  // 基准 0：除数 0 → 方向按符号可判、幅度 null（无可比基准、不落 ∞）；两侧皆 0 → none + 0。
  if (prevRatio === 0) {
    if (currRatio === 0) return { ...base, direction: "none", magnitudePct: 0 };
    return { ...base, direction: currRatio > 0 ? "up" : "down", magnitudePct: null };
  }

  // 两侧有限 number 且基准非 0：方向 + 幅度%（round 2 位）。
  const direction = currRatio > prevRatio ? "up" : currRatio < prevRatio ? "down" : "none";
  const magnitudePct = roundPct(((currRatio - prevRatio) / prevRatio) * 100);
  return { ...base, direction, magnitudePct };
};

/** 是否为有限 number（区分组级三态里的数值态 vs "auto"/"unknown"）。 */
const isFiniteNumber = (value: number | "auto" | "unknown"): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** 幅度% round 至 2 位小数（避免浮点尾噪，确定性可断言）。 */
const roundPct = (pct: number): number => Math.round(pct * 100) / 100;

/**
 * 倍率变化事件产出（change 002 · TODO-S4，spec §3.3 行为 4）。
 * 仅当 `detection.direction` 为 `up`/`down` **且**达阈值时铸事件：
 *   - 缺省 `thresholdPct` → 任何 up/down 变化都产；
 *   - 给定 `thresholdPct` → `magnitudePct === null`（无可比基准，**不漏「被悄悄改贵」**）**或**
 *     `Math.abs(magnitudePct) >= thresholdPct` 才产。
 * 铸事件：`id = deps.idGen!()`（**激活** 001 留空的 `idGen`，前缀 `rce-`、遵第 13 条；禁数组长度作 id）、
 * `ts = deps.now().toISOString()`、`type="ratio-change"`、透传 `groupId`/`direction`/`magnitudePct`，
 * `oldRatio`/`newRatio` 取 `detection` 旧 / 新值（仅可比时产事件故必 number）。
 * `direction === "none"`（含不可比）→ 返 `null`、不产事件、**不消耗 id**。
 * **纯计算、零端点 / 零 relay 调用**（AC-7）。
 */
export const buildRatioChangeEvent = (
  detection: RatioChangeDetection,
  deps: ProbeDeterminismDeps,
  thresholdPct?: number,
): RatioChangeEvent | null => {
  // 仅 up/down 产事件；none / 不可比 → null（不消耗 id）。
  if (detection.direction === "none") return null;

  // 阈值闸：缺省全产；给定阈值时 null 幅度（无可比基准）视为达阈值（不漏被悄悄改贵）、否则按 |幅度| 比较。
  if (thresholdPct !== undefined && detection.magnitudePct !== null) {
    if (Math.abs(detection.magnitudePct) < thresholdPct) return null;
  }

  // 仅可比时产事件，故 old/new 必为 number（基准 0 分支 old=0、new 非 0 数字，亦 number）。
  const oldRatio = detection.oldRatio;
  const newRatio = detection.newRatio;
  if (typeof oldRatio !== "number" || typeof newRatio !== "number") return null;

  const idGen = deps.idGen;
  if (idGen === undefined) {
    throw new Error("buildRatioChangeEvent requires deps.idGen to mint a stable ratio-change id.");
  }

  return {
    type: "ratio-change",
    id: idGen(),
    groupId: detection.groupId,
    direction: detection.direction,
    magnitudePct: detection.magnitudePct,
    oldRatio,
    newRatio,
    ts: deps.now().toISOString(),
  };
};
