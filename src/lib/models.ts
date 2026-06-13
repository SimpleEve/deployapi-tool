import type { DeployNewApiErrorKind } from "./deployNewApiClient";

export type ClientKind = "claude" | "codex";

export type HealthStatus = "unknown" | "ok" | "warn" | "fail";

export type KeyValidityStatus = "unknown" | "valid" | "disabled" | "expired" | "quota_exceeded";

export type GroupConnectivityStatus =
  | "unknown"
  | "ok"
  | "timeout"
  | "blocked"
  | "model_unavailable";

export interface ServerProfile {
  id: string;
  displayName: string;
  baseUrl: string;
  userId: string;
  accessTokenRef: string;
  lastVerifiedAt?: string;
}

export interface GroupSnapshot {
  id: string;
  label: string;
  routeHint: string;
  ratio: number | "auto" | "unknown";
  modelFamilies: string[];
  models: string[];
  status: HealthStatus;
  /**
   * 后端 `/api/user/self/groups` 的人类描述（change 004-real-group-read · §3.A.1 / §9 裁定）。
   * real 组由 `normalizeGroups` 填；mock/legacy 构造点可省（设可选以最小化夹具 churn）。
   */
  desc?: string;
}

export interface UsageSnapshot {
  usedTokens: number;
  totalTokens: number | null;
  usedToday: number;
  usedQuota: number;
  remainQuota: number | null;
  unlimitedQuota: boolean;
  quotaPerUnit: number;
  resetAt?: string;
}

export interface KeyHealthResult {
  dimension: "key-validity";
  tokenId: string;
  status: KeyValidityStatus;
  checkedAt?: string;
  latencyMs?: number;
  message: string;
}

export interface GroupRequestHealthResult {
  dimension: "group-real-request";
  tokenId: string;
  groupId: string;
  status: GroupConnectivityStatus;
  checkedAt?: string;
  latencyMs?: number;
  model: string;
  message: string;
}

export interface TokenHealth {
  keyValidity: KeyHealthResult;
  groupRequest: GroupRequestHealthResult;
}

export interface KeySnapshot {
  id: string;
  name: string;
  maskedKey: string;
  secretRef: string;
  groupId: string;
  /**
   * 「额度关注」标记（quota watch，app-state change 008-watch-retirement · TODO-S3 语义定名）：
   * 驱动 Overview 额度关注表的**花费聚焦**子集与 `watchedKeyIds` 持久化——与 `groupWatch`
   * （健康 / 倍率监控关注）**语义分家、各司其职**：「监控」单元唯一为分组（快测
   * `testWatchedGroupConnectivity` 已改源 `watchedGroupIds()`），key ★ 不再承载监控语义。
   * R7「双监控真源」债以语义分家清偿；字段名与持久化形态不变（字段级改名 defer）。
   */
  watched: boolean;
  usage: UsageSnapshot;
  modelLimits: string[];
  expiresAt?: string;
  lastAccessAt?: string;
  health: TokenHealth;
}

export interface QuotaThresholds {
  redUsd: number;
  yellowUsd: number;
}

/**
 * 全局监控运行配置（app-state change 008-watch-retirement 收口）。
 * REMOVED（008 · TODO-S1，brainstorm 决策 5/8）：
 *  - `testModel`：全局测试模型已被每组 `GroupWatchConfig.probeModel` 取代——三条选模型链
 *    （per-key / per-group 探测 + client-apply）均已去全局跳点（见 stateService / clientPlans）。
 *  - `realRequestEnabled`：从未接线（零逻辑消费）；「允不允许花钱真检测」语义已内化进双维探测原语
 *    （dim1 免费过才 dim2 计费）；全局总闸需求 slice D 自动调度设计时再评估。
 * REMOVED（010 · 2026-06-12 节奏简化）：
 *  - `refreshIntervalMs`：额度/密钥/倍率刷新改**固定 30s**（管理接口、不耗模型额度，无需可配——
 *    常量 `QUOTA_REFRESH_INTERVAL_MS` 落 stateService）；可配节奏只剩**全局探测频率** `probeIntervalMs`。
 */
export interface WatchConfig {
  enabledTokenIds: string[];
  timeoutMs: number;
  /**
   * 全局分组探测频率 ms（010 · 2026-06-12 节奏简化：取代 per-group `GroupWatchConfig.probeIntervalMs`）。
   * 调度回路对每个已关注分组按此统一节奏自动探测（dim2 耗额度，故可配、默认 60s；012 后关注即探测）。
   */
  probeIntervalMs: number;
  paused: boolean;
  notifyOnRecovery: boolean;
  autoStart: boolean;
  quotaThresholds: QuotaThresholds;
  /**
   * 事件日志保留条数上限（change 011-event-log-system · 决策 4）。默认 1000，可配 [100, 10000]；
   * 与 `logMaxAgeDays` **两者同时生效、先到先裁**（push 与 restore 双处经 `applyLogRetention` 施加）。
   */
  logMaxEntries: number;
  /** 事件日志保留天数上限（change 011 · 决策 4）。默认 7，可配 [1, 90]；与 `logMaxEntries` 取交集语义。 */
  logMaxAgeDays: number;
}

export interface BackupRecord {
  id: string;
  client: ClientKind;
  sourcePath: string;
  backupPath: string;
  createdAt: string;
  reason: string;
}

export interface ClientProfile {
  client: ClientKind;
  appliedTokenId?: string;
  providerName?: string;
  model?: string;
  configPath: string;
  lastAppliedAt?: string;
  lastTest?: KeyHealthResult | GroupRequestHealthResult;
  restartRequired: boolean;
}

/**
 * 结构化事件日志条目（app-state change 011-event-log-system · TODO-S1）。
 *
 * **i18n 契约**：`messageKey` **必须是 i18n `events.*` 键**（en/zh 双语目录见 i18n.ts）；显示时经
 * `formatEventMessage(locale, messageKey, params)` 按当前语言翻译插值——历史条目随语言切换整体跟随。
 * 类型留 `string`（非 I18nKey 强类型）：持久化日志可能携带旧版本已改名的键，强类型会崩兼容读；
 * 渲染期**缺失键回显键名**防崩（formatEventMessage 兜底）。
 *
 * REMOVED（011 · R7 不平均）：旧 `message` 渲染串字段——push 时渲染死英文串与结构化键双真源必漂移。
 * `params` 值为机器语义原值（status/kind 等不翻译，组 id / key 名原样入参）。
 */
export interface EventLogEntry {
  id: string;
  at: string;
  level: "info" | "ok" | "warn" | "fail";
  /** i18n `events.*` 键（约定必须是；渲染缺失键回显键名防崩）。 */
  messageKey: string;
  /** 翻译插值参数（`{name}`/`{group}`/`{status}` 等占位的原值；无参事件省略）。 */
  params?: Record<string, string | number>;
  tokenId?: string;
}

/**
 * 数据源标记（change 001-bootstrap-wire-read-snapshot · fork A）。
 * `mock`=未接线/未加载的占位初值（createMockDeployNewApiState）；`live`=已回灌真实读快照。
 * 临时桥的一部分——`002` v2 根重写时随状态形状重写一并收口。
 */
export type StateDataSource = "mock" | "live";

/**
 * 加载态（change 001 · TODO-S4）。`idle`=未触发；`loading`=加载中；`success`=回灌成功；`error`=失败（不吞错/不返0）。
 */
export type LoadState = "idle" | "loading" | "success" | "error";

/**
 * 已脱敏的加载错误（change 001 · TODO-S4）。`kind`=下游 8-kind 分类（network/auth/...）；
 * `message` 恒已脱敏（无明文/无完整 Key——下游 client 已经 redactSecret）。**绝不含凭据**。
 */
export interface LoadError {
  kind: string;
  message: string;
}

export interface DeployToolState {
  server: ServerProfile;
  groups: GroupSnapshot[];
  keys: KeySnapshot[];
  watch: WatchConfig;
  clients: Record<ClientKind, ClientProfile>;
  backups: BackupRecord[];
  events: EventLogEntry[];
  lastRefreshedAt?: string;
  /**
   * 当前 keys/balance/spend 的数据来源（change 001 · fork A 临时桥）。
   * 未加载时为 `mock`（占位初值）；`loadFromServer` 回灌后为 `live`。`002` 根重写时收口。
   */
  dataSource?: StateDataSource;
  /** 真实读快照加载态（change 001 · TODO-S4）。未触发时缺省视为 `idle`。 */
  loadState?: LoadState;
  /** 上次加载失败的分类错误（已脱敏，change 001 · TODO-S4）；成功/未触发时为 undefined。 */
  lastLoadError?: LoadError;
  /**
   * 账户余额概要（change 001 · TODO-S3：真实读快照的账户级「钱」，来自 `/api/user/self`）。
   * 与 `keys[].usage` 的逐 key 合计不同——此为账户级权威余额。未加载真实数据时为 undefined。
   * 临时桥：`002` 根重写时并入 `AccountSnapshot`。
   */
  balance?: AccountBalanceSummary;
  /**
   * 今日消耗读出（change 001 · TODO-S3：来自 `/api/data/self` + `/api/log/self/stat`，分维度降级如实透传）。
   * 未加载真实数据时为 undefined。临时桥：`002` 根重写时并入 `SpendSeries`/`AccountSnapshot`。
   */
  spend?: SpendReadout;
  /** Current-week spend readout, sourced from aggregate data buckets only. */
  weekSpend?: SpendReadout;
  /**
   * 分组连通健康真源（change 004-wire-real-probe · TODO-S1）：每个被探测分组的最新 `ProbeResult`，
   * key=groupId（MVP 单实例 per-provider）。手动 test intent 经 group-monitor 双维探测原语产出后覆盖式写入。
   *
   * **连通健康的唯一真源**——per-key `health.{keyValidity,groupRequest}` 从中派生回填（spec §3.3 第 8 条 / P1-2）；
   * `groups[].status` 不据此回填（仍 unknown，留 app-state 后续收口）。
   * 运行态、不持久化（spec §3.3 第 14 条）；初值 `{}`（空映射占位，不伪造探测结果）。
   * **零明文**：只存归因/双维分类事实/id 引用/checkedAt/已脱敏 message——探针 key 明文绝不入此字段。
   */
  probeResults: Record<string, ProbeResult>;
  /**
   * 倍率采样历史真源（change 005-wire-ratio-loop · TODO-S1）：每组最近 N 个 `RatioSample`，
   * key=groupId（MVP 单 provider，key 语义 = `(provider, groupId)`）。在既有读快照回灌路径
   * （`applyReadSnapshot`，`loadFromServer`/`refresh` 共用）on-refresh 被动捕获 → append + 裁剪保留窗口
   * （default N=50）；**非新建 auto-timer**（auto 调度 defer slice D）。
   *
   * 运行态、不持久化（spec §3.3 第 14 条；恢复后由真实读回灌）；初值 `{}`（空映射占位，不伪造历史）。
   * **零 relay、零额度消耗**——倍率回路纯只读（成本分离硬约束）。
   */
  ratioHistory: Record<string, RatioSample[]>;
  /**
   * 倍率变化领域事件流（change 005-wire-ratio-loop · TODO-S4 / §9 第 1 条承载体决策）：
   * `applyReadSnapshot` 捕获倍率后经 group-monitor `detectRatioChange` + `buildRatioChangeEvent` 产出的
   * `RatioChangeEvent`（含 direction/magnitudePct/oldRatio/newRatio/groupId/ts/`rce-` id）。
   *
   * **承载体决策（§9 第 1 条 impl-time 取一）**：用**独立结构化流** `ratioEvents` 承载领域字段（供 notifications
   * 精确消费），而非把领域字段塞进 `EventLogEntry`（其形态仅 id/at/level/message/tokenId，不容领域字段）；
   * 同时在人读 `events` 流推一条摘要 `EventLogEntry`（人读日志可见涨跌）。两条流的 id 共用同一注入 `idGen`
   * 单调序号（`rce-`/`evt-` 前缀），遵 spec §3.3 第 13 条。封顶 50、最新在前（与 `events` 同范式）。
   *
   * 运行态、不持久化（spec §3.3 第 14 条）；初值 `[]`。
   */
  ratioEvents: RatioChangeEvent[];
  /**
   * 按 provider 的分组关注 / 探针配置切片（change 006-group-watch-state · TODO-S1）：
   * key=groupId（**与 `probeResults` / `ratioHistory` 同款 `Record<groupId, _>` 范式**，MVP 单 provider，
   * key 语义 = `(provider, groupId)`、结构 per-provider 预留）。承载 D1 新增的**分组关注单元**（`GroupWatchConfig.watched`）
   * 与每组探针配置（探针 key / 模型 / 启停；频率已升全局，010）；初值 `{}`（空映射占位，不伪造关注）。
   *
   * **与既有 `KeySnapshot.watched`（额度关注）语义分家、互不写对方**（change 008-watch-retirement ·
   * TODO-S3）——分组监控关注走本字段 + `toggleGroupWatch`，key 额度关注走 `KeySnapshot.watched` +
   * `toggleWatch`；「监控」单元唯一为分组：快测 `testWatchedGroupConnectivity` 已改源
   * `watchedGroupIds()`（本字段派生），不再读 `key.watched`。R7 双真源债以语义分家清偿。
   * **持久化**：本字段进持久化切片（`PersistedSettings.groupWatch`，version 1→2 兼容读）；`probeKeyId` 是
   * **token id 引用、非明文**（过 `assertNoPlaintextSettings` 兜底）。调度消费（009/010/012）：
   * **已关注分组**按**全局** `watch.probeIntervalMs` 统一节奏自动探测（关注即探测，无 per-group 启停）。
   */
  groupWatch: Record<string, GroupWatchConfig>;
}

/**
 * 单组关注 / 探针配置（change 006-group-watch-state · TODO-S1，spec §3.4 GroupWatchConfig per-provider）。
 * 落 `DeployToolState.groupWatch[groupId]`；MVP 单 provider，结构 per-provider 预留。
 *
 * **安全**：`probeKeyId` 是 **`KeySnapshot.id` 的 token id 引用**——**绝不明文 / 非 secretRef**；
 * 无则该组 unprobeable。全字段 id / bool / number / string、无凭据，可安全持久化。
 */
export interface GroupWatchConfig {
  /** 分组 id（= `GroupSnapshot.id`，亦即 `groupWatch` 的 key）。 */
  groupId: string;
  /** 分组关注单元（D1 新增）：该组是否被 ★ 关注。与 `KeySnapshot.watched` 并存、互不写对方。 */
  watched: boolean;
  /**
   * 探针 token 的 id 引用（= `KeySnapshot.id`，**绝不明文 / 非 secretRef**）；无则该组 unprobeable。
   * 由 `setGroupProbeKey` 经 group-monitor/003 `suggestProbeKey` 算建议后写入；用户可手改。
   */
  probeKeyId?: string;
  /** 探测模型（dim1 可用模型轻量项建议）；无可用模型时省略。 */
  probeModel?: string;
  // REMOVED（010 · 2026-06-12 节奏简化）：`probeIntervalMs?` per-group 频率退场——探测节奏升**全局**
  // `WatchConfig.probeIntervalMs` 统一控制（旧持久化条目中的该字段兼容读时被剥除）。
  // REMOVED（012 · 2026-06-12 启停收口）：`probeEnabled` per-group 启停退场——「已关注但停用探测」是
  // 冗余第三态（关注=要监控=自动探测；不想探测就取消关注；全局总闸 paused 管所有自动行为）。
  // 旧持久化条目中的该字段兼容读时被剥除。
}

export interface SummaryMetrics {
  totalKeys: number;
  watchedKeys: number;
  /** 已关注 ★ 分组数（`connectivity` 桶的分母；2026-06-12 连通汇总收口为分组单位）。 */
  watchedGroups: number;
  availableKeys: number;
  usedTokens: number;
  totalTokens: number | null;
  usedQuotaUsd: number | null;
  totalQuotaUsd: number | null;
  remainingUsd: number | null;
  /** 已关注分组的探测归因分桶（ok=healthy / fail=确证故障 / warn=探测失败·无法测 / unknown=未探测）。 */
  connectivity: {
    ok: number;
    warn: number;
    fail: number;
    unknown: number;
  };
}

export type ConfigWriteOperation =
  | {
      type: "backup";
      sourcePath: string;
      backupPath: string;
    }
  | {
      type: "merge-json";
      targetPath: string;
      patch: Record<string, unknown>;
      preserveUnknownFields: true;
    }
  | {
      type: "merge-toml";
      targetPath: string;
      providerName: string;
      patch: Record<string, unknown>;
      preserveUnknownFields: true;
    }
  | {
      type: "write-tool-secret";
      targetPath: string;
      key: string;
      secretRef: string;
    };

export interface ClientApplyPlan {
  client: ClientKind;
  tokenId: string;
  configPath: string;
  backupPath: string;
  operations: ConfigWriteOperation[];
  protectedPaths: string[];
  restartRequired: boolean;
  notes: string[];
}

// ---------------------------------------------------------------------------
// newapi-client 读快照域类型（change 001-bootstrap-read-snapshot · spec §3.2）
// 归一化产物刻意复用上方 KeySnapshot/UsageSnapshot/ServerProfile 形状，便于 app-state 零摩擦接线。
// ---------------------------------------------------------------------------

/**
 * 账户余额概要（spec §3.2「账户余额概要」；来自 `/api/user/self`）。
 * 额度按 quota.ts 单位换算成「钱」（`remain_quota / quota_per_unit`，500000≙$1）。
 */
export interface AccountBalanceSummary {
  /** 当前分组（用户视角生效分组）。 */
  currentGroup: string;
  /** 已用额度（原始配额单位，来自 `used_quota`）。 */
  usedQuota: number;
  /** 剩余额度（原始配额单位，来自 `remain_quota`）；无限额度时为 null。 */
  remainQuota: number | null;
  /** 请求数（来自 `request_count`）。 */
  requestCount: number;
  /** 是否无限额度（来自 `unlimited_quota`）。 */
  unlimitedQuota: boolean;
  /** 换算单位（默认 DEFAULT_QUOTA_PER_UNIT）。 */
  quotaPerUnit: number;
  /** 已用额度换算成「钱」。 */
  usedUsd: number;
  /** 剩余额度换算成「钱」；无限额度时为 null。 */
  remainingUsd: number | null;
}

/**
 * 账户消耗小时桶（spec §3.2「账户消耗时序」；来自 `/api/data/self`）。
 * 「今日」聚合不在 newapi-client（属上层 account-spend），本片只产桶级原料。
 */
export interface SpendBucket {
  /** 桶时间戳（Unix 秒，小时对齐；来自 `created_at`/`timestamp` 等候选键）。 */
  timestamp: number;
  /** 该桶消耗额度（原始配额单位，来自 `quota`）。 */
  quota: number;
  /** 该桶消耗额度换算成「钱」。 */
  quotaUsd: number;
  /** 该桶合计 token（来自 `token_used`）。 */
  tokenUsed: number;
  /** 该桶请求数（来自 `count`）。 */
  count: number;
}

/**
 * 统计可用性（spec §3.4 统计降级）。`no-data` = 未开启统计或真实零消耗（后端不可区分，不细分两态——细分属 defer/spec §7）。
 */
export type SpendAvailability = "available" | "no-data";

/**
 * 统一降级措辞（spec §3.2 / §3.4）。`no-data` 维度恒挂此 note，避免散落多份字面量。
 */
export const SPEND_NO_DATA_NOTE = "无消耗数据（未开启统计或无消耗）";

/**
 * 今日消耗读出（spec §3.2「账户消耗时序」+「统计可用性标记」）。
 * 桶级时序来自 `/api/data/self`；窗口 quota 合计来自 `/api/log/self/stat`（`data.quota`）。
 *
 * **决策 2 分维度降级（change REFINEMENTS P1-2）**：钱维度与 token 维度各自独立可用性——
 *   - **钱维度**（`money`）：data/self 桶 quota 合计为主源；data/self 不可用时**回落** log/self/stat 的窗口 quota 合计；
 *     仅当两源都无数据时才 `no-data`。故关闭 `DataExportEnabled`、但 `LogConsumeEnabled` 仍开时钱维度仍 available。
 *   - **token 维度**（`token`）：唯一来源是 data/self 桶的 `token_used`；data/self 不可用即 `no-data`
 *     （走统一「无消耗数据」语义，**不伪造 0**、不回落——log/self/stat 不含 token 拆分）。
 * 不把两维合并为单一全局 availability，因二者在「关 DataExport·开 LogConsume」场景下取值不同。
 */
export interface SpendDimensionReadout {
  /** 该维度可用性：available=有真实数据，no-data=未开启统计或无消耗（不可区分）。 */
  availability: SpendAvailability;
  /** 统一降级措辞，仅在 availability="no-data" 时出现（= SPEND_NO_DATA_NOTE）。 */
  note?: string;
}

/**
 * 钱维度读出：在 SpendDimensionReadout 基础上带窗口 quota 合计（原始单位 + 「钱」）。
 * `windowQuota` 优先取 log/self/stat 的 `data.quota`；log 不可用但有桶时回落桶 quota 合计。
 */
export interface SpendMoneyReadout extends SpendDimensionReadout {
  /** 窗口内 quota 合计（原始配额单位）；无数据时为 null。 */
  windowQuota: number | null;
  /** 窗口 quota 合计换算成「钱」；无数据时为 null。 */
  windowQuotaUsd: number | null;
  /** 合计来源：`log-stat`=取自 /api/log/self/stat；`buckets`=log 不可用时回落 data/self 桶合计；`none`=无数据。 */
  source: "log-stat" | "buckets" | "none";
}

/** token 维度读出：仅 SpendDimensionReadout（合计 token 桶级原料在 buckets 里，本片不算「今日 token 总和」）。 */
export type SpendTokenReadout = SpendDimensionReadout;

/**
 * 今日消耗读出（spec §3.2「账户消耗时序」+「统计可用性标记」）。
 * 桶级时序来自 `/api/data/self`；窗口 quota 合计来自 `/api/log/self/stat`（`data.quota`）。
 * 分维度降级见 `SpendMoneyReadout`/`SpendTokenReadout`（决策 2）。
 */
export interface SpendReadout {
  /** 小时桶时序（来自 `/api/data/self`）；无数据时为空数组（不伪造 0 桶）。 */
  buckets: SpendBucket[];
  /** 钱维度（窗口 quota 合计 + 可用性；含 data/self→log/self/stat 回落）。 */
  money: SpendMoneyReadout;
  /** token 维度（仅可用性；data/self 不可用即 no-data，不回落、不伪造 0）。 */
  token: SpendTokenReadout;
  /** 换算单位（默认 DEFAULT_QUOTA_PER_UNIT）。 */
  quotaPerUnit: number;
}

/**
 * 读快照 Key 视图（change REFINEMENTS P2-3）。
 *
 * 完整 `KeySnapshot` 还要求 `secretRef`/`watched`/`health` 三个**本读路径无法从 `/api/token/` 拿到**的字段：
 *   - `secretRef`：完整 Key 的安全引用——本片只产 masked、绝不取完整 Key，故**无每-key secretRef**；
 *   - `watched`：关注配置属上层 app-state/group-monitor，传输层读快照无此概念；
 *   - `health`：双维健康（key 有效性 + 分组连通）需 `/v1/models` 探针 + relay（defer 到 003），本片**不在线探测**。
 *
 * 因此读快照用本视图类型而非笼统复用完整 `KeySnapshot` 后用标量 `unknown` 赋 `health`：
 * 本视图**省略** `secretRef`/`watched`（上层接线时补），`health` 用**完整 `TokenHealth` 对象**（两维 status 均 `unknown` 占位，
 * 明示「未探测、非本片职责」），保持 `health` 为对象而非标量、与完整 `KeySnapshot` 结构兼容。
 * 其余字段（id/name/maskedKey/groupId/usage/modelLimits/expiresAt/lastAccessAt）取自 token 自身字段，与完整 `KeySnapshot` 同义。
 */
export type ReadKeySnapshot = Omit<KeySnapshot, "secretRef" | "watched">;

/**
 * 读快照（change 001 聚合产物 · spec §3.2 工具快照的「余额 + Key 列表 + 今日消耗 + 分组」子集）。
 * 含分组（列表 / 倍率 / 描述 / 模型族 / 模型列表；models/modelFamilies 由 /api/pricing 合并填实（006）、
 * 真实健康 defer 切片 B（探测）→ status 标 unknown）。供上层 app-state 替换 mock 消费。
 */
export interface ToolReadSnapshot {
  server: Pick<ServerProfile, "id" | "baseUrl" | "userId">;
  balance: AccountBalanceSummary;
  /** Key 列表（读路径视图：无每-key secretRef/watched，health 为两维 unknown 占位，见 ReadKeySnapshot）。 */
  keys: ReadKeySnapshot[];
  spend: SpendReadout;
  weekSpend: SpendReadout;
  /**
   * 用户 usable 分组（change 004-real-group-read · 来自 `/api/user/self/groups`）：列表 / 倍率 / 描述；
   * models/modelFamilies 由 `/api/pricing` 合并填实（change 006-pricing-read）、真实健康 defer 切片 B（探测）
   * → status 标 unknown。listGroups 失败时降级为 `[]`、getPricing 失败时各组 models/modelFamilies 退 `[]`
   * 且组级 ratio 不变（均不拖垮承重读）。
   */
  groups: GroupSnapshot[];
  /** 翻页到总量上限被截断时为 true（spec §3.4 翻页取全设上限）。 */
  keysTruncated: boolean;
  /** 取数时刻（ISO）。 */
  fetchedAt: string;
}

// ---------------------------------------------------------------------------
// group-monitor 连通探测域类型（change 001-bootstrap-dual-probe · spec §3.2 连通探测输出）
// 双维探测（dim1 /v1/models 有效性 → dim2 /v1/chat/completions 连通）+ 四态归因的产出形状。
// 纯领域类型，零明文（仅 probeKeyId 引用，绝不含 key 值）。
// ---------------------------------------------------------------------------

/**
 * 连通探测五态归因（spec §3.3 行为 5 规范集；fix 2026-06-12 增 `probe-failed` 防冤判）：
 *   - `healthy`：dim1 过 + dim2 拿到合法 completion（组通）。
 *   - `probe-key-invalid`：dim1 被**明确拒绝**（auth/permission/quota——key 本身的问题，探针该换；dim2 未执行）。
 *   - `probe-failed`：dim1 因网络/超时/服务端等**非 key 之罪**失败——无法判定探针 key 与分组状态
 *     （与 `dim1ToKeyValidity` 的「network/timeout → unknown 不冤判」同口径；dim2 未执行）。
 *   - `group-route-down`：dim1 过但 dim2 未拿到合法 completion（组路由/上游挂，非归咎探针 key）。
 *   - `unprobeable`：组无可用 key（caller 无 tokenId 可解析出 key，未发任何 relay）。
 */
export type ProbeAttribution =
  | "healthy"
  | "probe-key-invalid"
  | "probe-failed"
  | "group-route-down"
  | "unprobeable";

/**
 * dim1 探测结果（消费 newapi-client `testKeyValidity` 已分类 `KeyValidityResult`）。
 * `valid`=探针 key 有效性；`availableModels`=该 key 可用模型（`data[].id`）；
 * `errorKind`=失效分类（8-kind 之一，仅 `!valid` 时）。归因据此判 `probe-key-invalid`（不自 parse 裸码）。
 */
export interface ProbeDim1Result {
  valid: boolean;
  availableModels: string[];
  status?: number;
  errorKind?: DeployNewApiErrorKind;
  latencyMs: number;
}

/**
 * dim2 探测结果（消费 newapi-client `testGroupConnectivity` 已分类 `RelayConnectivityResult`）。
 * `connected`=拿到合法 completion（HTTP 2xx 且非业务失败体，由 newapi-client 判定）；
 * `errorKind`=失败分类（仅 `!connected` 时）。归因据此判 `group-route-down`（不自 parse 裸码）。
 */
export interface ProbeDim2Result {
  connected: boolean;
  model: string;
  status?: number;
  errorKind?: DeployNewApiErrorKind;
  latencyMs: number;
}

/**
 * 单组连通探测产出（spec §3.2 连通探测输出 · ProbeResult 形状）。
 * **连通健康真源**——app-state 落 `probeResults` 子树、回填 per-key health（不回填 `groups[].status`，spec §3.4 P1-2）。
 *
 * 安全（spec §3.3 行为 12）：`probeKeyId` **仅 id 引用、绝不含明文 key 值**；`message` 为已脱敏人读摘要（零凭据片段）。
 * `dim2` 为 `null` 当 dim1 未过（`probe-key-invalid` / `probe-failed`）或 `unprobeable`（未执行 dim2）。
 */
export interface ProbeResult {
  groupId: string;
  /** 被测探针 token 的 id 引用（绝不明文 key 值）。`unprobeable` 时为该组本应用的 token id 或空串。 */
  probeKeyId: string;
  attribution: ProbeAttribution;
  dim1: ProbeDim1Result;
  /** dim1 未过（probe-key-invalid / probe-failed）或 unprobeable 时为 null（dim2 未执行）。 */
  dim2: ProbeDim2Result | null;
  /** 探测时刻（ISO，注入 now() 产出）。 */
  checkedAt: string;
  /** 端到端延迟（ms）。 */
  latencyMs: number;
  /** 已脱敏人读摘要（含归因类别 + 可选 HTTP 状态 + 延迟，零明文 key）。 */
  message: string;
}

// ---------------------------------------------------------------------------
// group-monitor 倍率回路域类型（change 002-ratio-loop · spec §3.2 倍率回路输出）
// 倍率归一化（RatioSample）+ 涨跌/变化检测（RatioChangeDetection）+ ratio-change 事件（RatioChangeEvent）。
// 纯领域类型；组级 ratio 三态与 GroupSnapshot.ratio 同源；幅度 null = 无可比基准（不落 ∞）。
// ---------------------------------------------------------------------------

/**
 * 归一化倍率采样（spec §3.2「归一化倍率快照 / RatioSample」；change 002 · TODO-S1）。
 * 由 newapi-client 已合并的倍率原料归一化而来——组倍率以 `self/groups` 为准（pricing 不覆盖）、
 * `pricing` 的每模型 `model_ratio` 补 `perModel`、`auto`/`unknown` 透传。注入 `now()` 产 `capturedAt`。
 */
export interface RatioSample {
  /** 分组 id（与 GroupSnapshot.id 同源）。 */
  groupId: string;
  /** 组级倍率（三态，与 GroupSnapshot.ratio 同源；`self/groups` 为准，pricing 不覆盖）。 */
  ratio: number | "auto" | "unknown";
  /**
   * 每模型倍率（pricing `model_ratio`，可选；pricing 缺失 / 降级时省略）。
   * **键语义（model name vs id）以 newapi-client 006 合并产物为准**——006 的 pricing `data[]` 主键即
   * `model_name`（后端 `model/pricing.go` 的 `ModelName json:"model_name"`），故本片采 `model_name` 为键，
   * 形状恒 `Record<string, number>`（见 change §4.1 第 1 点锚点）。
   */
  perModel?: Record<string, number>;
  /** 采样时刻（ISO，注入 now()）。 */
  capturedAt: string;
}

/**
 * 倍率涨跌 / 变化检测结论（spec §3.2「涨跌结论」；change 002 · TODO-S1 / TODO-S3）。
 * 以历史上一个有效采样（prev）为基准，算组级方向 + 幅度%。`auto`/`unknown` 任一侧 → 不可比
 * （方向 none、magnitudePct null）；基准 0 / 除数 0 → 方向按符号可判、magnitudePct null（无可比基准、不落 ∞）。
 */
export interface RatioChangeDetection {
  groupId: string;
  /** 方向：涨 / 跌 / 平（含不可比 / 首次 / 无变化）。 */
  direction: "up" | "down" | "none";
  /** 幅度%（round 2 位）；`null` = 无可比基准（基准 0 / 不可算 / 不可比 auto·unknown）。 */
  magnitudePct: number | null;
  /** 基准倍率（prev.ratio，三态）。 */
  oldRatio: number | "auto" | "unknown";
  /** 本次倍率（curr.ratio，三态）。 */
  newRatio: number | "auto" | "unknown";
}

/**
 * 倍率变化领域事件（spec §3.2「倍率变化事件」；change 002 · TODO-S1 / TODO-S4）。
 * 仅 `up`/`down` 达阈值产事件（`none`/ 不可比不产）；**零文案**（人格化吐槽归 notifications）。
 *
 * `magnitudePct` 允许 `null`——仅出现在基准 0 / 不可算分支（此时 `oldRatio=0`、`newRatio` 为非 0 数字，
 * 故 `oldRatio`/`newRatio` 恒 number 不与 null 矛盾）；其余可比分支 magnitudePct 为有限数。
 * 仅可比时产事件，故 `oldRatio`/`newRatio` 恒 `number`（不含 `"auto"`/`"unknown"`）。
 */
export interface RatioChangeEvent {
  /** 事件类型判别。 */
  type: "ratio-change";
  /** 稳定 id（注入 idGen 铸，前缀 `rce-`，遵 app-state 第 13 条 id 契约；禁数组长度作 id）。 */
  id: string;
  groupId: string;
  /** 只 up/down 产事件。 */
  direction: "up" | "down";
  /** 幅度%（round 2 位）；`null` = 无可比基准（基准 0 / 不可算，此时 old=0、new 为非 0 数字）。 */
  magnitudePct: number | null;
  /** 基准倍率（仅可比时产事件，恒 number；基准 0 分支 = 0）。 */
  oldRatio: number;
  /** 本次倍率（仅可比时产事件，恒 number）。 */
  newRatio: number;
  /** 事件时刻（ISO，注入 now()）。 */
  ts: string;
}
