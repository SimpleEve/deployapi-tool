import { buildClientApplyPlan } from "./clientPlans";
import type { SecretResolver } from "./configAdapters";
import { credentialStore } from "./credentialStore";
import {
  DeployNewApiClient,
  DeployNewApiClientError,
  redactSecret,
  type DeployNewApiFetch,
} from "./deployNewApiClient";
import { loadToolReadSnapshot, type ReadSnapshotInput } from "./deployNewApiSnapshot";
import { resolveRuntimeFetch } from "./runtimeFetch";
import {
  buildRatioChangeEvent,
  detectRatioChange,
  dim1ToKeyValidity,
  dim2ToGroupConnectivity,
  isDedicatedProbe,
  normalizeRatioSnapshot,
  probeGroupConnectivity,
  suggestProbeKey,
  type ProbeClientHandle,
  type ProbeDeterminismDeps,
  type ProbeGroupConnectivityInput,
  type ProbeTimeouts,
} from "./groupMonitor";
import { createEmptyDeployNewApiState } from "./mockDeployNewApi";
import type {
  ClientApplyPlan,
  ClientKind,
  DeployToolState,
  EventLogEntry,
  GroupConnectivityStatus,
  GroupWatchConfig,
  KeySnapshot,
  KeyValidityStatus,
  LoadError,
  ProbeAttribution,
  ProbeResult,
  RatioChangeEvent,
  RatioSample,
  ReadKeySnapshot,
  ServerProfile,
  SummaryMetrics,
  TokenHealth,
  ToolReadSnapshot,
  WatchConfig,
} from "./models";
import type { PlatformConfigPaths } from "./platformPaths";
import { remainingUsdForUsage, totalUsdForUsage, usedUsdForUsage } from "./quota";
import {
  createEventLogStore,
  persistEventLog,
  restoreEventLog,
  type EventLogStorePort,
} from "./eventLogStore";
import {
  createRuntimeCacheStore,
  persistRuntimeCache,
  restoreRuntimeCache,
  type RuntimeCachePort,
} from "./runtimeCache";
import {
  createSettingsStore,
  persistSettings,
  restoreSettings,
  type RestoreResult,
  type SettingsStorePort,
  type UiPreferences,
} from "./settingsStore";
import { publishSettingsChanged } from "./settingsSync";
import { defaultLocale } from "./i18n";

/** 注入的真实读快照加载器签名（change 001 · TODO-S1，默认指向 loadToolReadSnapshot）。 */
export type LoadReadSnapshotFn = (input: ReadSnapshotInput) => Promise<ToolReadSnapshot>;

/**
 * 探测调用上下文（change 004-wire-real-probe · TODO-S2）。承载构造 newapi-client 所需的连接料：
 * 连接配置 + secretRef→明文解析器 + 运行时 fetch。**管理 token 明文的解析发生在注入实现内部**
 * （`resolveProbeKey` 默认实现里 `await resolveSecret(accessTokenRef)`），与 `loadFromServer` 同口径
 * （app-state 只透传 resolver + ref、不接触**管理** token 明文）。
 */
export interface ProbeContext {
  server: Pick<ServerProfile, "id" | "baseUrl" | "userId" | "accessTokenRef">;
  resolveSecret: SecretResolver;
  fetch?: DeployNewApiFetch;
  /** 全局请求超时（`watch.timeoutMs`）。透传给构造的 client 作默认超时（getTokenKey 现取 / dim1 / dim2 同口径）。 */
  timeoutMs?: number;
}

/**
 * 探针 key 现取句柄（change 004-wire-real-probe · TODO-S2，getTokenKey 现取契约注入面）。
 * 默认实现经 newapi-client `resolveProbeKey(tokenId)`（`getTokenKey`+`extractKey`，管理鉴权）
 * reveal **被测 token** 的完整 key 值返回——app-state 在打探针前现取被测 key 明文（喂 group-monitor → dim1/dim2 Bearer）。
 *
 * 返回的明文**仅 transit**：app-state 收进一个局部变量、传探测原语、用毕即弃（try/finally），
 * **绝不入 state/probeResults/事件/日志**。测试注入 fake 返回固定明文并断言被调 tokenId。
 */
export type ResolveProbeKeyFn = (ctx: ProbeContext, tokenId: string) => Promise<string>;

/**
 * dim1/dim2 传输句柄工厂（change 004-wire-real-probe · TODO-S2）。
 * 默认构造一个 `DeployNewApiClient`（仅需 server + fetch；dim1/dim2 的 Bearer 是**被测 key 值**、按调用传入，
 * 不用管理 token，故工厂**不解析管理明文**）。测试注入 fake 句柄（vi.fn 计数 dim1/dim2）。
 */
export type CreateProbeClientFn = (ctx: ProbeContext) => ProbeClientHandle;

/**
 * 双维探测原语句柄（change 004-wire-real-probe · TODO-S2）。默认 = group-monitor `probeGroupConnectivity`
 * （dim1 过才 dim2、四态归因、产出 `ProbeResult`）。测试注入 fake 返回固定 `ProbeResult` 并断言被调入参
 * （groupId/probeKeyId/probeKeyPlaintext/model）。
 */
export type ProbeConnectivityFn = (
  input: ProbeGroupConnectivityInput,
  client: ProbeClientHandle,
  deps: ProbeDeterminismDeps,
  timeouts?: ProbeTimeouts,
) => Promise<ProbeResult>;

/**
 * 探针 key 现取默认实现（change 004-wire-real-probe · TODO-S2）。
 * 入口内 `await resolveSecret(accessTokenRef)` 解析**管理** token 明文 → 仅作局部变量构造 `DeployNewApiClient` →
 * `resolveProbeKey(tokenId)`（管理鉴权 `POST /api/token/:id/key` → `extractKey` 取串）现取**被测 token** 完整 key 值。
 * 管理 token 明文与被测 key 明文都仅在此函数内 transit、用毕即弃；本函数只把**被测 key 值**返给 app-state
 * （app-state 再以局部变量 transit、传探测原语、finally 清）。
 */
const defaultResolveProbeKey: ResolveProbeKeyFn = async (ctx, tokenId) => {
  const accessToken = await ctx.resolveSecret(ctx.server.accessTokenRef);
  const client = new DeployNewApiClient({
    server: {
      baseUrl: ctx.server.baseUrl,
      userId: ctx.server.userId,
      accessTokenRef: ctx.server.accessTokenRef,
    },
    accessToken,
    fetch: ctx.fetch,
    timeoutMs: ctx.timeoutMs,
  });
  return client.resolveProbeKey(tokenId);
};

/**
 * dim1/dim2 传输句柄默认工厂（change 004-wire-real-probe · TODO-S2）。
 * dim1（`/v1/models`）/ dim2（`/v1/chat/completions`）的 Bearer 是**被测 key 值**（按调用传入，见 `ProbeClientHandle`），
 * 不带管理头、不用管理 token——故此处构造的 client **不传 accessToken**（不触管理明文解析）。
 */
const defaultCreateProbeClient: CreateProbeClientFn = (ctx) =>
  new DeployNewApiClient({
    server: {
      baseUrl: ctx.server.baseUrl,
      userId: ctx.server.userId,
      accessTokenRef: ctx.server.accessTokenRef,
    },
    fetch: ctx.fetch,
    timeoutMs: ctx.timeoutMs,
  });

export interface StateServiceOptions {
  initialState?: DeployToolState;
  now?: () => Date;
  paths: PlatformConfigPaths;
  /**
   * 真实读快照加载器（change 001 · TODO-S1）。默认 `loadToolReadSnapshot`（真实实现）；
   * 测试注入替身（不触真实后端/不触真实 invoke，AC-L1）。
   */
  loadReadSnapshot?: LoadReadSnapshotFn;
  /**
   * secretRef→明文解析器（change 001 · TODO-S1）。默认 `credentialStore.resolve`。
   * **app-state 永不接触 token 明文**——只把此 resolver + `accessTokenRef` 注入 loadToolReadSnapshot，
   * 明文生命周期完全在 newapi-client 入口内（slice2 决策 3）。测试注入 fake resolver。
   */
  resolveSecret?: SecretResolver;
  /**
   * 用户设置持久化端口（fix 设置不持久化）。默认按运行时选 Tauri store / 内存兜底（`createSettingsStore`）。
   * 设置变更后服务把**非密切片**（含 secretRef 指针、绝无明文）落盘；测试注入内存替身。
   */
  settingsStore?: SettingsStorePort;
  /**
   * 运行态检测缓存端口（change 007-persist-check-results · TODO-S2）。默认按运行时选
   * Tauri store / 内存 no-op（`createRuntimeCacheStore`）。探测回灌 / 读快照回灌后服务把
   * `probeResults` / live keyHealth / `ratioHistory` 经**独立队列**落 `runtime-cache.json`
   * （与 `settingsStore` 两文件、两队列、两断言完全解耦）；测试注入内存替身。
   */
  runtimeCacheStore?: RuntimeCachePort;
  /**
   * 事件日志持久化端口（change 011-event-log-system · TODO-S4）。默认按运行时选
   * Tauri store / 内存 no-op（`createEventLogStore`）。pushEvent / clearEventLog 写点后服务把
   * 结构化 `events` 经**独立队列**落 `event-log.json`（与 settings / runtime-cache 三文件、
   * 三队列、三断言完全解耦）；测试注入内存替身。
   */
  eventLogStore?: EventLogStorePort;
  /**
   * 落盘时附带的 UI 偏好（theme/language——它们是 App 的 React state，不在 DeployToolState 内）。
   * App 在 theme/language 变更时经 `setUiPreferences` 同步进服务；缺省 dark/defaultLocale。
   */
  uiPreferences?: UiPreferences;
  /**
   * 探针 key 现取句柄（change 004-wire-real-probe · TODO-S2）。默认 `defaultResolveProbeKey`
   * （newapi-client `resolveProbeKey`，管理鉴权现取被测 key 明文）。测试注入 fake 返回固定明文、断言被调 tokenId。
   */
  resolveProbeKey?: ResolveProbeKeyFn;
  /**
   * dim1/dim2 传输句柄工厂（change 004-wire-real-probe · TODO-S2）。默认 `defaultCreateProbeClient`
   * （构造 newapi-client，仅 server+fetch）。测试注入 fake 句柄（零真实耗额度/不打后端）。
   */
  createProbeClient?: CreateProbeClientFn;
  /**
   * 双维探测原语（change 004-wire-real-probe · TODO-S2）。默认 group-monitor `probeGroupConnectivity`。
   * 测试注入 fake 返回固定 `ProbeResult`、断言被调入参。
   */
  probeConnectivity?: ProbeConnectivityFn;
  /**
   * 注入式**单调序号源**（change 005-wire-ratio-loop · TODO-S2，遵 spec §3.3 第 13 条 id 契约）。
   * 返回一个**进程内单调递增、永不复用**的序号串；本地新生实体 id 由 `mintId(prefix)` 拼成
   * `<prefix>-<seq>-<now>`（`evt-`/`rce-`）。**严禁**以数组长度 / 当前条数作 id（删中间项致长度回退撞历史 id、
   * 同毫秒连发撞 id）——本项正是为消除 `pushEvent` 旧 `evt_${events.length+1}` 违约而引入。
   *
   * 默认（构造器）= 进程内从 0 起的单调闭包（`let seq = 0; () => String(seq++)`）；
   * 测试注入固定序号工厂（从 0 起）保重放确定（AC-6）。
   */
  idGen?: () => string;
}

/**
 * 进程内单调序号源工厂（change 005-wire-ratio-loop · TODO-S2，遵 spec §3.3 第 13 条 id 契约）。
 * 返回一个从 0 起、每调用 +1、**永不复用**的序号串生成闭包；与「数组长度 / 当前条数」彻底解耦
 * （故删中间项后新生 id 不与历史撞、同毫秒连发亦不撞——序号本身保唯一）。
 * 默认构造（生产）每个 service 实例独立一条序号；测试可注入等价固定工厂保重放确定（AC-6）。
 */
export const createMonotonicIdGen = (): (() => string) => {
  let seq = 0;
  return () => String(seq++);
};

/**
 * 今日窗口推导 helper（change 001 · TODO-G1）。纯函数、确定性——吃注入的 `now()`，不直读系统时钟。
 *
 * 口径（impl-time，change §9 / §8）：取**本地当天 00:00 → now** 的 Unix 秒区间。
 * 时区口径须与 newapi-client `/api/data/self` 窗口约定一致；本片按本地当天 00:00 实现并标注，
 * 实测若不符按实测改此一处（change §9 今日窗口时区口径）。
 *
 * `start` = 本地当天 00:00:00 的 Unix 秒；`end` = now 的 Unix 秒；保证 `start <= end`（同日恒成立）。
 */
export const todayWindowSeconds = (now: Date): { start: number; end: number } => {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const start = Math.floor(startOfDay.getTime() / 1000);
  const end = Math.floor(now.getTime() / 1000);
  return { start, end: Math.max(start, end) };
};

export const weekWindowSeconds = (now: Date): { start: number; end: number } => {
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const daysSinceMonday = (startOfDay.getDay() + 6) % 7;
  const startOfWeek = new Date(startOfDay);
  startOfWeek.setDate(startOfDay.getDate() - daysSinceMonday);
  const start = Math.floor(startOfWeek.getTime() / 1000);
  const end = Math.floor(now.getTime() / 1000);
  return { start, end: Math.max(start, end) };
};

export type StateListener = (state: DeployToolState) => void;

const cloneState = (state: DeployToolState): DeployToolState =>
  structuredClone(state) as DeployToolState;

/**
 * 读路径 Key 视图 → 完整 `KeySnapshot` 映射（change 001 · TODO-S2 映射器的一部分，临时桥）。
 *
 * ⚠️ 临时桥（fork A）——`002` v2 根重写时随 `applyReadSnapshot` 一并替换/删除。
 *
 * `ReadKeySnapshot` 省略 `secretRef`/`watched`（读路径无此概念，见 models.ts ReadKeySnapshot 注）：
 *  - `watched`：**按 id 保留既有关注态**（change §8/§9 合并口径——关注属上层，读刷新不应冲掉；
 *    无既有项时默认 `false`，不伪造关注）。
 *  - `secretRef`：占位空串（**不伪造完整 Key 引用**；完整 Key 安全引用属 settings/store 接线，本片无每-key secretRef）。
 *  - `health`：读快照的 `health` 恒为两维 `unknown` 占位、**非权威**（per-key 真值只产自探测路径）。
 *    change 007（spec §3.3 行为 8 修订）：调用方按三级规则算出 `health` 覆盖传入——live 既有真值按 id 保留
 *    → 重启恢复 overlay 按 tokenId 套用 → 占位（不伪造）；未传 `health` 时透传读快照占位（兼容旧路径）。
 *  - 其余字段（id/name/maskedKey/groupId/usage/modelLimits/expiresAt/lastAccessAt）直接透传（已 masked）。
 */
const mapReadKeyToKeySnapshot = (
  readKey: ReadKeySnapshot,
  existing: KeySnapshot | undefined,
  watched = false,
  health?: TokenHealth,
): KeySnapshot => ({
  ...readKey,
  watched: existing?.watched ?? watched,
  secretRef: existing?.secretRef ?? "",
  health: health ?? readKey.health,
});

/** 未分类错误的固定安全消息——不回显任何未受信文本，杜绝明文/完整 Key 渗入（AC-5）。 */
const GENERIC_LOAD_ERROR_MESSAGE = "Read snapshot failed.";

const diagnosticString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? redactSecret(value) : undefined;

const diagnosticNumber = (value: unknown): string | undefined =>
  typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;

const diagnosticBoolean = (value: unknown): string | undefined =>
  typeof value === "boolean" ? String(value) : undefined;

const formatDeployNewApiDiagnostics = (details: unknown): string | undefined => {
  if (!details || typeof details !== "object") return undefined;
  const request = (details as { request?: unknown }).request;
  if (!request || typeof request !== "object") return undefined;

  const requestRecord = request as Record<string, unknown>;
  const headers = requestRecord.headers && typeof requestRecord.headers === "object"
    ? (requestRecord.headers as Record<string, unknown>)
    : {};
  const token = requestRecord.token && typeof requestRecord.token === "object"
    ? (requestRecord.token as Record<string, unknown>)
    : {};

  const parts = [
    ["url", diagnosticString(requestRecord.url)],
    ["method", diagnosticString(requestRecord.method)],
    ["userId", diagnosticString(requestRecord.userId)],
    ["newApiUser", diagnosticString(headers.newApiUser)],
    ["auth", diagnosticString(headers.authorization)],
    ["tokenLen", diagnosticNumber(token.normalizedLength)],
    ["inputLen", diagnosticNumber(token.inputLength)],
    ["hadAuthorizationHeader", diagnosticBoolean(token.inputHadAuthorizationHeader)],
    ["hadBearer", diagnosticBoolean(token.inputHadBearerPrefix)],
    ["normalizedChanged", diagnosticBoolean(token.normalizedChanged)],
    ["emptyToken", diagnosticBoolean(token.emptyAfterNormalize)],
  ]
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${value}`);

  return parts.length > 0 ? `diagnostics: ${parts.join("; ")}` : undefined;
};

/**
 * 把任意加载失败归一为已脱敏的 `LoadError`（change 001 · TODO-S4）。
 *
 * 安全口径（AC-5，凭据泄露=高 blast-radius）：
 *  - `DeployNewApiClientError`（newapi-client 8-kind）与 `CredentialStoreError`（凭据 kind）的 `.message`
 *    **在各自类构造时已被其源头 redact**（可信脱敏点）——二者皆有 `.kind`，此处直接采用其 message + kind。
 *  - **未分类/未知错误的 message 是未受信文本**：`redactSecret` 仅按 `Bearer …`/`sk-…` 模式脱敏，
 *    无法保证捕获任意形态的明文密钥。故对未知错误**不回显其原始 message**，改用固定安全串 + `kind:"unknown"`，
 *    从根上杜绝任意明文渗入（比「按模式脱敏后回显」更安全；first-principles 覆盖 R8）。
 */
const classifyLoadError = (error: unknown): LoadError => {
  if (error instanceof DeployNewApiClientError) {
    const diagnostics = formatDeployNewApiDiagnostics(error.details);
    return {
      kind: error.kind,
      message: [redactSecret(error.message), diagnostics].filter(Boolean).join(" | "),
    };
  }
  // CredentialStoreError 等带 .kind 且 message 已在源头脱敏的结构化错误。
  if (
    error instanceof Error &&
    "kind" in error &&
    typeof (error as { kind: unknown }).kind === "string"
  ) {
    const e = error as Error & { kind: string };
    return { kind: e.kind, message: redactSecret(e.message) };
  }
  // 未知错误：message 未受信 → 一律不回显，用固定安全串。
  return { kind: "unknown", message: GENERIC_LOAD_ERROR_MESSAGE };
};

/**
 * 倍率采样历史保留窗口（change 005-wire-ratio-loop · TODO-S4 / §9 第 4 条）。
 * 保守 default N=50（与 `events`/`ratioEvents` 封顶同量级）；精确值（含可配 / per-provider 粒度 / T 维度）
 * 待 P2-4 同一 app-state 设置项 change 联合钉死（防 default 漂移）。append 后 `slice(-N)` 裁剪最旧。
 */
const RATIO_HISTORY_LIMIT = 50;

/**
 * 全局探测频率下限（010 · 2026-06-12 节奏简化，毫秒）：`watch.probeIntervalMs` 的写入合法性闸——
 * 防误配荒谬小频率打爆后端/烧额度（探测 dim2 计费）。下限 15s（探测对象只有已关注分组、串行执行，
 * 15s 已足够激进）。
 */
const MIN_PROBE_INTERVAL_MS = 15_000;

/**
 * 额度/密钥/倍率自动刷新周期（010 · 2026-06-12 节奏简化，**固定 30s 不可配**）。
 * 读快照走管理接口（/api/user/self 等）、**不消耗模型额度**——无需用户可配；固定值让
 * 「额度多久新鲜一次」对用户恒定可预期（UI 文案据此写死「30 秒」）。导出供 UI 展示。
 */
export const QUOTA_REFRESH_INTERVAL_MS = 30_000;

/**
 * 调度回路 tick 周期（slice D · brainstorm 2026-06-12）。tick 只做到期判定（纯内存比较），
 * 1s 粒度让「把频率从 300s 改到 15s」之类的配置变更下一秒即生效——零重建定时器。
 */
const SCHEDULER_TICK_MS = 1_000;

/** 一天的毫秒数（事件日志保留天数换算用）。 */
const DAY_MS = 86_400_000;

/** 事件日志保留条数可配范围（change 011-event-log-system · 决策 4，withWatchConfig 校验口径）。 */
export const LOG_MAX_ENTRIES_BOUNDS = { min: 100, max: 10_000 } as const;

/** 事件日志保留天数可配范围（change 011 · 决策 4）。 */
export const LOG_MAX_AGE_DAYS_BOUNDS = { min: 1, max: 90 } as const;

/**
 * 事件日志保留裁剪（change 011-event-log-system · TODO-S4，纯函数可测）。
 *
 * 口径（决策 4）：`logMaxEntries`（最近 N 条）∧ `logMaxAgeDays`（最近 D 天）**两者同时生效、先到先裁**：
 *  - 先按时间窗过滤：`at` 早于 `now - D 天` 的条目裁掉（时间戳不可解析的条目容忍保留，不因坏元数据毁日志）；
 *  - 再按条数封顶：events 最新在前，`slice(0, N)` 裁最旧。
 * push 与 restore 双处施加（pushEvent 内 / restoreFromStore 恢复时）。确定性：吃注入 now、零副作用。
 */
export const applyLogRetention = (
  events: EventLogEntry[],
  watch: Pick<WatchConfig, "logMaxEntries" | "logMaxAgeDays">,
  now: Date,
): EventLogEntry[] => {
  const cutoff = now.getTime() - watch.logMaxAgeDays * DAY_MS;
  const fresh = events.filter((event) => {
    const at = new Date(event.at).getTime();
    return Number.isNaN(at) ? true : at >= cutoff;
  });
  return fresh.slice(0, watch.logMaxEntries);
};

/** 某组无既有 `GroupWatchConfig` 时的默认条目（不伪造关注 / 探针——watched=false；012 后无启停字段）。 */
const defaultGroupWatchConfig = (groupId: string): GroupWatchConfig => ({
  groupId,
  watched: false,
});

const eventLevelForKeyValidity = (status: KeyValidityStatus): EventLogEntry["level"] =>
  status === "valid" ? "ok" : "fail";

/**
 * `ratio-change` 方向 → 人读事件流级别（change 005 · TODO-S4）：
 * 涨（变贵，用户该警惕「被悄悄改贵」）→ `warn`；跌（变便宜）→ `info`。零文案人格化（吐槽归 notifications）。
 */
const eventLevelForRatioChange = (direction: RatioChangeEvent["direction"]): EventLogEntry["level"] =>
  direction === "up" ? "warn" : "info";

/**
 * `ratio-change` 人读摘要参数投影（change 011-event-log-system · TODO-S4，替代已删除的
 * `ratioChangeMessage` 渲染串）：结构化键 `events.ratioUp`/`events.ratioDown` + `{group}/{old}/{new}/{pct}`
 * 参数（`null` 幅度 = 无可比基准，标 n/a、不落 ∞）。结构化领域字段仍在 `ratioEvents`。
 */
const ratioChangeEventParams = (event: RatioChangeEvent): Record<string, string | number> => ({
  group: event.groupId,
  old: event.oldRatio,
  new: event.newRatio,
  pct: event.magnitudePct === null ? "n/a" : `${event.magnitudePct}%`,
});

const eventLevelForGroup = (status: GroupConnectivityStatus): EventLogEntry["level"] => {
  if (status === "ok") return "ok";
  if (status === "timeout") return "warn";
  return "fail";
};

/**
 * 关注分组归因 → 连通汇总桶（2026-06-12 入口收口：连通汇总单位由 per-key groupRequest 改为
 * **已关注分组的探测归因**——监控单元唯一为分组，底部状态栏/托盘/总览 tile 同口径）。
 *   healthy → ok；group-route-down / probe-key-invalid → fail（确证的故障）；
 *   probe-failed / unprobeable → warn（探测通道问题/无法测，非确证故障）；未探测（undefined）→ unknown。
 */
const connectivityBucketForAttribution = (
  attribution: ProbeAttribution | undefined,
): keyof SummaryMetrics["connectivity"] => {
  if (attribution === "healthy") return "ok";
  if (attribution === "group-route-down" || attribution === "probe-key-invalid") return "fail";
  if (attribution === "probe-failed" || attribution === "unprobeable") return "warn";
  return "unknown";
};

export class DeployToolStateService {
  private state: DeployToolState;
  private readonly listeners = new Set<StateListener>();
  private readonly now: () => Date;
  private readonly paths: PlatformConfigPaths;
  /** 注入的真实读快照加载器（change 001 · TODO-S1）。默认真实实现，测试注入替身。 */
  private readonly loadReadSnapshot: LoadReadSnapshotFn;
  /** 注入的 secretRef→明文解析器（change 001 · TODO-S1）。app-state 只透传给加载器、永不接触明文。 */
  private readonly resolveSecret: SecretResolver;
  /** 用户设置持久化端口（fix 设置不持久化）。设置变更后落盘非密切片（含 secretRef 指针、无明文）。 */
  private readonly settingsStore: SettingsStorePort;
  /** 运行态检测缓存端口（change 007 · TODO-S2）。探测/读快照回灌后经独立队列落盘，与 settings 完全解耦。 */
  private readonly runtimeCacheStore: RuntimeCachePort;
  /** 事件日志持久化端口（change 011 · TODO-S4）。pushEvent/clearEventLog 写点后经独立队列落盘。 */
  private readonly eventLogStore: EventLogStorePort;
  /** 落盘附带的 UI 偏好（theme/language）；App 经 setUiPreferences 同步。 */
  private uiPreferences: UiPreferences;
  /** 注入的探针 key 现取句柄（change 004 · TODO-S2）。默认管理鉴权现取被测 key 明文。 */
  private readonly resolveProbeKey: ResolveProbeKeyFn;
  /** 注入的 dim1/dim2 传输句柄工厂（change 004 · TODO-S2）。默认构造 newapi-client。 */
  private readonly createProbeClient: CreateProbeClientFn;
  /** 注入的双维探测原语（change 004 · TODO-S2）。默认 group-monitor probeGroupConnectivity。 */
  private readonly probeConnectivity: ProbeConnectivityFn;
  /**
   * 注入的单调序号源（change 005 · TODO-S2，遵 spec §3.3 第 13 条）。默认进程内从 0 起单调闭包；
   * 本地新生实体 id 经 `mintId(prefix)` 拼 `<prefix>-<seq>-<now>`，序号永不复用、与数组长度解耦。
  */
  private readonly idGen: () => string;
  private settingsPersistQueue: Promise<void> = Promise.resolve();
  /**
   * 运行态检测缓存独立持久化队列（change 007 · TODO-S2）。与 `settingsPersistQueue` **完全分离**——
   * 缓存断言失败 / save 失败只丢弃缓存该次落盘，绝不阻塞、绝不波及 settings 落盘路径。
   */
  private runtimeCachePersistQueue: Promise<void> = Promise.resolve();
  /** 缓存落盘合并标记（change-review P2-2 背压）：已有排队中的落盘任务时不再追加，批量探测不逐 key 重复 IO。 */
  private runtimeCachePersistScheduled = false;
  /**
   * 事件日志独立持久化队列（change 011 · TODO-S4，镜像 settings 队列范式）。与 settings / runtime-cache
   * 队列**完全分离**——日志断言失败 / save 失败只丢弃日志该次落盘，绝不阻塞、绝不波及其它持久化路径。
   */
  private eventLogPersistQueue: Promise<void> = Promise.resolve();
  /** 日志落盘合并标记（review 011 P2-2，镜像 runtimeCache 背压）：已有排队任务不再追加，批量探测/高频 push 不逐条重复 IO。 */
  private eventLogPersistScheduled = false;
  /**
   * 重启恢复的 per-key 健康 overlay（change 007 · TODO-S3）：`restoreFromStore` 自缓存读出暂存，
   * 首次 live 读快照归并时按 tokenId 套用。**映射本身在套用后保留**（幂等；无匹配 id 的条目自然淘汰——
   * 下次落盘以当前 keys 重新提取、孤儿不回写，change §8 风险 4 缓解）。
   */
  private restoredKeyHealth: Record<string, TokenHealth> = {};

  constructor({
    initialState,
    now = () => new Date(),
    paths,
    loadReadSnapshot = loadToolReadSnapshot,
    resolveSecret = credentialStore.resolve,
    settingsStore = createSettingsStore(),
    runtimeCacheStore = createRuntimeCacheStore(),
    eventLogStore = createEventLogStore(),
    uiPreferences = { theme: "dark", language: defaultLocale },
    resolveProbeKey = defaultResolveProbeKey,
    createProbeClient = defaultCreateProbeClient,
    probeConnectivity = probeGroupConnectivity,
    idGen = createMonotonicIdGen(),
  }: StateServiceOptions) {
    this.state = cloneState(initialState ?? createEmptyDeployNewApiState());
    this.paths = paths;
    this.now = now;
    this.loadReadSnapshot = loadReadSnapshot;
    this.resolveSecret = resolveSecret;
    this.settingsStore = settingsStore;
    this.runtimeCacheStore = runtimeCacheStore;
    this.eventLogStore = eventLogStore;
    this.uiPreferences = uiPreferences;
    this.resolveProbeKey = resolveProbeKey;
    this.createProbeClient = createProbeClient;
    this.probeConnectivity = probeConnectivity;
    this.idGen = idGen;
    this.syncClientPaths();
  }

  /**
   * 同步 App 的 UI 偏好（theme/language）进服务，供后续落盘时随切片一并写入。
   * App 在 theme/language 变更时调用——并主动触发一次落盘（UI 偏好变更也算设置变更）。
   */
  setUiPreferences = (preferences: UiPreferences): void => {
    this.uiPreferences = preferences;
    this.persistSettings();
  };

  /**
   * 把当前**非密设置切片**落盘（fire-and-forget；失败记日志、不阻断 UI / 不抛给调用方）。
   * 内部经 `persistSettings`，落盘前**强制 assert 无明文**（accessTokenRef 必须空或 `secure:`，
   * 序列化无 `Bearer …`/`sk-…` 哨兵）；assert 失败即抛、绝不落盘——此处 catch 记日志（fail-closed 不致崩）。
  */
  private persistSettings(): void {
    const stateSnapshot = cloneState(this.state);
    const uiSnapshot = { ...this.uiPreferences };

    this.settingsPersistQueue = this.settingsPersistQueue
      .then(async () => {
        await persistSettings(this.settingsStore, stateSnapshot, uiSnapshot);
        publishSettingsChanged();
      })
      .catch((error: unknown) => {
        console.warn("Failed to persist user settings.", error);
      });
  }

  flushSettings = async (): Promise<void> => {
    await this.settingsPersistQueue;
  };

  /**
   * 把当前**运行态检测缓存**（probeResults / live keyHealth / ratioHistory）落盘（change 007 · TODO-S2）。
   * fire-and-forget：走**独立** `runtimeCachePersistQueue`（与 `settingsPersistQueue` 分离，互不阻塞）；
   * `assertNoPlaintextRuntimeCache` 断言失败 / 端口 save 失败 → **只丢弃缓存该次落盘 + console.warn**，
   * 绝不抛给意图调用方、绝不波及 settings 持久化路径（两文件、两队列、两断言完全解耦，change §3.A.1）。
   *
   * 合并背压（change-review P2-2）：已有排队中的落盘任务时不再追加新任务——任务**执行时**取最新 state 快照，
   * 批量探测（`testWatchedGroupConnectivity` 串行 N 次回灌）场景靠此合并，不逐 key 重复 IO。
   */
  private persistRuntimeCache(): void {
    if (this.runtimeCachePersistScheduled) return;
    this.runtimeCachePersistScheduled = true;
    this.runtimeCachePersistQueue = this.runtimeCachePersistQueue
      .then(async () => {
        // 执行时先解除合并标记再取快照：执行期间的新写点会再排一个任务，不丢最新数据。
        this.runtimeCachePersistScheduled = false;
        await persistRuntimeCache(this.runtimeCacheStore, cloneState(this.state), this.now());
      })
      .catch((error: unknown) => {
        // fail-closed 不致崩：断言抛 / save 抛都只丢弃该次落盘并记日志，队列保持可用。
        this.runtimeCachePersistScheduled = false;
        console.warn("Failed to persist the runtime check cache; dropping this write.", error);
      });
  }

  /** 等待缓存落盘队列排空（测试 / 关停前同步点；与 `flushSettings` 对称、互不等待对方）。 */
  flushRuntimeCache = async (): Promise<void> => {
    await this.runtimeCachePersistQueue;
  };

  /**
   * 把当前**结构化事件日志**落 `event-log.json`（change 011 · TODO-S4）。
   * fire-and-forget：走**独立** `eventLogPersistQueue`（与 settings / runtime-cache 队列分离，互不阻塞）；
   * `assertNoPlaintextEventLog` 断言失败 / 端口 save 失败 → **只丢弃日志该次落盘 + console.warn**，
   * 绝不抛给意图调用方、绝不波及其它持久化路径（三文件、三队列、三断言完全解耦）。
   *
   * 合并背压（review 011 P2-2，镜像 runtimeCache change-review P2-2 范式）：已有排队中的落盘任务时
   * 不再追加新任务——任务**执行时**取最新 events 快照，批量探测/30s 自动刷新的高频 push 靠此合并，
   * 不逐条全量序列化重写文件。
   */
  private persistEventLog(): void {
    if (this.eventLogPersistScheduled) return;
    this.eventLogPersistScheduled = true;
    this.eventLogPersistQueue = this.eventLogPersistQueue
      .then(async () => {
        // 执行时先解除合并标记再取快照：执行期间的新写点会再排一个任务，不丢最新数据。
        this.eventLogPersistScheduled = false;
        const events = structuredClone(this.state.events) as EventLogEntry[];
        await persistEventLog(this.eventLogStore, events, this.now());
      })
      .catch((error: unknown) => {
        // fail-closed 不致崩：断言抛 / save 抛都只丢弃该次落盘并记日志，队列保持可用。
        this.eventLogPersistScheduled = false;
        console.warn("Failed to persist the event log; dropping this write.", error);
      });
  }

  /** 等待事件日志落盘队列排空（测试 / 关停前同步点；与其它 flush 对称、互不等待对方）。 */
  flushEventLog = async (): Promise<void> => {
    await this.eventLogPersistQueue;
  };

  getSnapshot = (): DeployToolState => this.state;

  subscribe = (listener: StateListener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  replaceStateFromPeer = (state: DeployToolState): DeployToolState => {
    this.state = cloneState(state);
    this.emit();
    return this.getSnapshot();
  };

  /**
   * 手动刷新（change 001 · TODO-S4）：重新加载真实读快照并回灌（手动刷新触发点）。
   *
   * 行为切换（向后兼容受控破坏，change §7）：由原「mock 自增」改为「重新 `loadFromServer()`」。
   * 调用方签名不变（`(): void`-兼容；返回 Promise 供需要等待者 await），同步触发即返回最新（加载中）快照。
   * 失败不吞错、不返 0、不冒充 mock——错误经 `loadFromServer` 挂分类错误态（已脱敏）。
   */
  refresh = (): Promise<DeployToolState> => this.loadFromServer();

  /**
   * 启动恢复（fix 设置不持久化）：从持久化端口读非密切片，**一次性** merge 进当前（mock 默认）初值，
   * 同步 UI 偏好进服务，并广播一次。返回 `RestoreResult`（含恢复出的 theme/language 供 App 套用 React state）。
   *
   * 缺失/首启/版本不符/损坏 → 不改 state（保持 mock 默认）、UI 偏好用默认、`restored:false`（恢复编排已记日志）。
   *
   * **安全**：切片本就无明文（只 accessTokenRef 指针）；恢复后 `accessTokenRef` 指向 keychain 条目，
   * 后续 `loadFromServer` 经 resolver 解析照常（本方法不碰 keychain、不解析明文）。
   * **不**触发 `persistSettings`（恢复≠变更，避免刚读就回写）；不 pushEvent（启动恢复不是用户操作）。
   *
   * 调用次序（App）：`await restoreFromStore()` → 套 theme/locale → `loadFromServer()`（用恢复出的连接配置探活）。
   *
   * **运行态检测缓存恢复（change 007 · TODO-S3）**：settings 恢复后读 `runtime-cache.json`（独立文件/端口；
   * 缺失/损坏/未来版本/load 抛错 → 空默认 + 记日志，**绝不影响 settings 恢复结果**，AC-6）——
   * `probeResults`/`ratioHistory` 直接灌入 state（带原 `checkedAt`/`capturedAt` 真值，不冒充新鲜；
   * 恢复的历史末项天然成为重启后首次涨跌检测基准，AC-4）；`keyHealth` 暂存私有 overlay，
   * 首次 live 读快照归并时按 tokenId 套用（AC-3）。settings + 缓存共用**同一次 emit**，
   * 不动 App.tsx 启动编排次序（change-review P2-4）。
   */
  restoreFromStore = async (): Promise<RestoreResult> => {
    const result = await restoreSettings(this.settingsStore, this.state);
    if (result.restored) {
      // 恢复出的客户端路径须**回写** this.paths（apply-plan 取 paths，而非 state.clients），
      // 否则下次 syncClientPaths / apply 会用平台默认覆盖恢复值。
      this.paths.claude.configPath = result.state.clients.claude.configPath;
      this.paths.codex.configPath = result.state.clients.codex.configPath;
      this.state = result.state;
      this.uiPreferences = result.ui;
    }

    // change 007：缓存恢复在 settings 恢复之后（独立端口、独立容错——缓存任何故障不连坐 settings）。
    const cache = await restoreRuntimeCache(this.runtimeCacheStore);
    const hasRestoredResults =
      Object.keys(cache.probeResults).length > 0 || Object.keys(cache.ratioHistory).length > 0;
    if (hasRestoredResults) {
      // 既有运行态优先（启动时本为 {}，spread 仅防御未来调用时序漂移）；恢复值只填空、不覆写。
      this.state = {
        ...this.state,
        probeResults: { ...cache.probeResults, ...this.state.probeResults },
        ratioHistory: { ...cache.ratioHistory, ...this.state.ratioHistory },
      };
    }
    // keyHealth 不直接灌 state（启动态 keys 还是 mock/空，无处可挂）——暂存 overlay 待首次 live 归并套用。
    this.restoredKeyHealth = cache.keyHealth;

    // change 011：事件日志恢复在 settings / 缓存恢复之后（独立端口、独立容错——日志任何故障不连坐两者）。
    // 恢复时即施加保留裁剪（用恢复后的 watch 配置 + 注入 now——跨重启过期条目在此被裁，AC-3）；
    // 恢复为空（首启/损坏/缺失）→ 保持当前初值（不清掉运行态既有条目、不伪造历史）。
    const eventLog = await restoreEventLog(this.eventLogStore);
    const restoredEvents = applyLogRetention(eventLog.events, this.state.watch, this.now());
    const hasRestoredEvents = restoredEvents.length > 0;
    if (hasRestoredEvents) {
      this.state = { ...this.state, events: restoredEvents };
    }

    if (result.restored || hasRestoredResults || hasRestoredEvents) {
      this.emit();
    }
    return result;
  };

  /**
   * 加载真实读快照意图（change 001 · TODO-S2，tracer ①②④ 主流程）。
   *
   * 流程：取连接配置（`server` 的 id/baseUrl/userId/accessTokenRef）+ 注入 `now()` 算今日窗口 →
   *   先置 `loadState="loading"` 并广播 → 调注入的 `loadReadSnapshot({ server, resolveSecret, window })` →
   *   成功：经映射器回灌（balance/keys/spend，旁路 mock，保持 masked，不可变 copy-on-write）+ `loadState="success"` →
   *   失败：挂分类错误态（8-kind，已脱敏，不吞错/不返0）+ `loadState="error"` → `emit()`。
   *
   * **安全（slice2 决策 3 / AC-5）**：app-state 只注入 `resolveSecret` + `accessTokenRef`，**永不接触 token 明文**；
   * 明文生命周期完全在 newapi-client 入口内。回灌/事件/错误全程无明文、无完整 Key。
   */
  loadFromServer = async (): Promise<DeployToolState> => {
    const server = this.state.server;
    const now = this.now();
    const dayWindow = todayWindowSeconds(now);
    const weekWindow = weekWindowSeconds(now);

    // 进入加载态（保留既有 keys/balance/spend 不动，避免闪空；不清错误直到有新结果）。
    this.state = { ...this.state, loadState: "loading" };
    this.emit();

    try {
      const snapshot = await this.loadReadSnapshot({
        server: {
          id: server.id,
          baseUrl: server.baseUrl,
          userId: server.userId,
          accessTokenRef: server.accessTokenRef,
        },
        resolveSecret: this.resolveSecret,
        window: dayWindow,
        weekWindow,
        // 修真机 CORS：真实 app 在 Tauri 运行时用 plugin-http 的 fetch（Rust 侧发请求、绕过 webview 强制 CORS）；
        // 非 Tauri（浏览器 dev / 测试）回落 globalThis.fetch。测试注入 fake loadReadSnapshot，本行对其透明
        // （fake 加载器不构造真实 client，不读 input.fetch）。
        fetch: resolveRuntimeFetch(),
        // 全局请求超时（watch.timeoutMs）：读快照管理请求与探测同口径。
        timeoutMs: this.state.watch.timeoutMs,
      });
      this.applyReadSnapshot(snapshot);
    } catch (error) {
      this.applyLoadError(error);
    }

    return this.getSnapshot();
  };

  /**
   * 读快照 → `DeployToolState` 映射/回灌（change 001 · TODO-S2/S3 映射器）。
   *
   * ⚠️ 临时桥（fork A）——`002` v2 group-centric 根重写时**替换/删除本方法**（连同 `mapReadKeyToKeySnapshot`、
   * `state.dataSource`/`balance`/`spend` 字段）。本桥把读路径 key-centric 快照映进现 key-centric `DeployToolState`，
   * 旁路 mock 让 Overview 立刻吃真实数据；v2 根（Provider/AccountSnapshot/SpendSeries/FocusState）属 `002`。
   *
   * 回灌四块：balance（账户级权威余额）、keys（`ReadKeySnapshot[]`→`KeySnapshot[]` 补 watched/secretRef）、
   * spend（今日消耗，分维度降级如实透传）、groups（真实 usable 分组，change 003-wire-real-groups）。
   * groups 直接赋值（上游 004 保证 `ToolReadSnapshot.groups` 与 `DeployToolState.groups` 同为 `GroupSnapshot[]`、
   * 降级为 `[]` 而非 undefined，故无需映射器、无需 `?? []` 兜底）；listGroups 降级致 `[]` 时如实置空、不回落 mock。
   * masked 原样保持，不引新明文落点（分组无凭据字段）。per-key `health.groupRequest` 不动（仍 mock，留切片 B）。
   */
  private applyReadSnapshot(snapshot: ToolReadSnapshot): void {
    const at = this.isoNow();
    const existingById = new Map(this.state.keys.map((key) => [key.id, key] as const));
    // change 007 · TODO-S3（change-review P1-2 钉死）：per-key health 保留闸读**归并前**的
    // `this.state.dataSource`——既有 health 只有产自上一次 live 快照才算真值、按 id 保留；
    // 归并前为 mock/初值 → 不保留（mock 占位健康绝不冒充真值，AC-10），转走重启恢复 overlay 或读快照占位。
    // **严禁**读下方同一字面量内正在写入的 `dataSource:"live"`（否则首次 mock→live 切换也满足闸，
    // 把 mock 占位 health 当真值保留，与 AC-9/AC-10 矛盾）。
    const wasLive = this.state.dataSource === "live";

    this.state = {
      ...this.state,
      dataSource: "live",
      loadState: "success",
      lastLoadError: undefined,
      lastRefreshedAt: at,
      server: {
        ...this.state.server,
        lastVerifiedAt: at,
      },
      balance: snapshot.balance,
      spend: snapshot.spend,
      weekSpend: snapshot.weekSpend,
      groups: snapshot.groups,
      keys: snapshot.keys.map((readKey) => {
        const existing = existingById.get(readKey.id);
        // health 三级规则（change 007 · spec §3.3 行为 8 修订；读快照 health 恒为占位、非权威）：
        //  ① live 既有真值按 id 保留（修「每次刷新冲回 unknown」现状缺陷，AC-2）；
        //  ② 否则套重启恢复 overlay[tokenId]（首次 live 归并，AC-3；overlay 映射保留、无匹配自然淘汰）；
        //  ③ 否则透传读快照 unknown 占位（不伪造，AC-3/AC-10）。
        const health = wasLive && existing ? existing.health : this.restoredKeyHealth[readKey.id];
        return mapReadKeyToKeySnapshot(
          readKey,
          existing,
          this.state.watch.enabledTokenIds.includes(readKey.id),
          health,
        );
      }),
    };
    // 成功读快照是 30s 自动心跳；只更新 lastRefreshedAt / 运行态缓存，避免把日志页刷成心跳流。
    // 异常、探测结果和倍率变化仍走事件流，保留用户需要追踪的动作与风险信号。
    this.captureRatioChanges();
    this.emit();
    // change 007 · TODO-S2：读快照回灌（含倍率捕获）完成后落运行态检测缓存——刷新写点，
    // 覆盖 ratioHistory 增量 + 保留/套用后的 keyHealth（fire-and-forget 独立队列，失败不阻断）。
    this.persistRuntimeCache();
  }

  /**
   * on-refresh 倍率捕获 → append + 裁剪 → 检测 vs 历史末项 → 达阈值产 `ratio-change`（change 005 · TODO-S4）。
   *
   * 在既有读快照回灌路径（`applyReadSnapshot`，`loadFromServer`/`refresh` 共用）回灌 `groups` **之后**被动调用——
   * **非新建 timer / 调度**（auto 倍率回路 defer slice D）。对回灌后的 `groups` 经 group-monitor 三纯函数：
   *  1) `normalizeRatioSnapshot(groups, undefined, deps)` 产 `RatioSample[]`（MVP `pricing=undefined`、perModel 省略，
   *     因 newapi-client 006 未把 pricing 维度透进 `ToolReadSnapshot`，组级倍率涨跌完整可用，见 change §7）。
   *  2) 逐组取 append **前**该组历史末项 `prev`（基准）→ append + 裁剪保留最近 N 点（`RATIO_HISTORY_LIMIT=50`）。
   *  3) `detectRatioChange(prev, sample)`（首次 `prev=undefined`→`none`；auto/unknown→不可比 `none`；基准 0→方向可判
   *     + 幅度 null）→ `buildRatioChangeEvent(detection, deps)`（缺省阈值=任何变化都产；`none`/不可比→null/不消耗 id）。
   *  4) 非 null 的 `RatioChangeEvent` 入独立结构化流 `ratioEvents`（封顶 50、最新在前），并推一条摘要 `EventLogEntry`
   *     进人读 `events` 流（§9 第 1 条承载体决策：领域字段走 `ratioEvents`、人读摘要走 `events`）。
   *
   * **确定性**：`now` 经注入 `this.now`、`ratio-change` id 经注入 `idGen`（`rce-` 前缀，**激活** 004 留空的 idGen）。
   * **成本分离硬约束（AC-8）**：全程消费纯函数、**零 relay / 零探测原语 / 零额度消耗**。
   * **不可变归并**：仅替换受影响组的 `ratioHistory[groupId]` 子树 + 替换 `ratioEvents` 数组；其余引用稳定。
   * emit 不在此（由 `applyReadSnapshot` 末尾统一一次广播，避免每组广播风暴，AC-1）。
   */
  private captureRatioChanges(): void {
    const deps: ProbeDeterminismDeps = {
      now: this.now,
      // 激活 idGen（004 探测路径留空）：给 ratio-change 事件铸 `rce-<seq>-<now>` 稳定 id（遵第 13 条）。
      idGen: () => this.mintId("rce"),
    };

    // perModel MVP 省略（pricing=undefined）：006 未把 pricing 维度透进 ToolReadSnapshot（change §7 cross-slice）。
    const samples: RatioSample[] = normalizeRatioSnapshot(this.state.groups, undefined, deps);
    if (samples.length === 0) return; // 降级 groups=[] → 无组可捕获、ratioHistory 不增、不产事件、不崩（AC 异常场景）。

    const nextHistory: Record<string, RatioSample[]> = { ...this.state.ratioHistory };
    const newEvents: RatioChangeEvent[] = [];

    for (const sample of samples) {
      const history = nextHistory[sample.groupId] ?? [];
      // 基准 = append 本次 sample **之前**的该组历史末项（首次无历史 → undefined → detect 返 none）。
      const prev = history.at(-1);
      // append + 裁剪保留最近 N 点（超窗裁剪最旧；不可变——新数组）。
      nextHistory[sample.groupId] = [...history, sample].slice(-RATIO_HISTORY_LIMIT);

      const detection = detectRatioChange(prev, sample);
      // 缺省阈值（任何变化都产）；none / 不可比 → null、不消耗 id（group-monitor 纯函数保证）。
      const event = buildRatioChangeEvent(detection, deps);
      if (event) newEvents.push(event);
    }

    // 不可变归并 ratioHistory（替换受影响子树后整体替换映射；其余组历史引用稳定）。
    this.state = { ...this.state, ratioHistory: nextHistory };

    // 入独立结构化流 ratioEvents（最新在前、封顶 50）+ 推人读摘要 EventLogEntry（§9 第 1 条承载体）。
    for (const event of newEvents) {
      this.state = {
        ...this.state,
        ratioEvents: [event, ...this.state.ratioEvents].slice(0, 50),
      };
      this.pushEvent(
        eventLevelForRatioChange(event.direction),
        event.direction === "up" ? "events.ratioUp" : "events.ratioDown",
        ratioChangeEventParams(event),
      );
    }
  }

  /**
   * 加载失败 → 挂分类错误态（change 001 · TODO-S4）。错误已脱敏、不吞错、不返 0/不冒充 mock。
   * 既有 keys/balance/spend 保留不动（不被 0 替代）；`loadState="error"` + `lastLoadError.kind` 供 UI 区分。
   */
  private applyLoadError(error: unknown): void {
    const loadError = classifyLoadError(error);
    this.state = {
      ...this.state,
      loadState: "error",
      lastLoadError: loadError,
    };
    this.pushEvent("fail", "events.snapshotFailed", { kind: loadError.kind, detail: loadError.message });
    this.emit();
  }

  toggleWatch = (tokenId: string, watched?: boolean): DeployToolState => {
    const key = this.requireKey(tokenId);
    const nextWatched = watched ?? !key.watched;

    this.state = {
      ...this.state,
      keys: this.state.keys.map((item) =>
        item.id === tokenId ? { ...item, watched: nextWatched } : item,
      ),
      watch: {
        ...this.state.watch,
        enabledTokenIds: nextWatched
          ? Array.from(new Set([...this.state.watch.enabledTokenIds, tokenId]))
          : this.state.watch.enabledTokenIds.filter((id) => id !== tokenId),
      },
    };
    this.pushEvent(
      "info",
      nextWatched ? "events.keyWatchOn" : "events.keyWatchOff",
      { name: key.name },
      tokenId,
    );
    this.emit();
    this.persistSettings();
    return this.getSnapshot();
  };

  switchGroup = (tokenId: string, groupId: string): DeployToolState => {
    const key = this.requireKey(tokenId);
    const group = this.state.groups.find((item) => item.id === groupId);
    if (!group) {
      throw new Error(`Unknown group: ${groupId}`);
    }

    this.state = {
      ...this.state,
      keys: this.state.keys.map((item) =>
        item.id === tokenId
          ? {
              ...item,
              groupId,
              health: {
                ...item.health,
                groupRequest: {
                  ...item.health.groupRequest,
                  groupId,
                  status: "unknown",
                  checkedAt: undefined,
                  latencyMs: undefined,
                  message: "Group changed; real request check pending.",
                },
              },
            }
          : item,
      ),
    };
    this.pushEvent("warn", "events.groupSwitched", { name: key.name, group: group.label }, tokenId);
    this.emit();
    return this.getSnapshot();
  };

  // -------------------------------------------------------------------------
  // 分组关注 / 探针配置 intents + selector（change 006-group-watch-state · slice D）
  //
  // 语义分家（change 008-watch-retirement · TODO-S3，R7「双监控真源」债以语义分家清偿）：
  //   key.watched = **额度关注**（花费聚焦，驱动 Overview 额度关注表 + watchedKeyIds 持久化）；
  //   groupWatch  = **健康 / 倍率监控关注**（监控单元唯一为分组；快测 testWatchedGroupConnectivity
  //   已改源 watchedGroupIds()）。二者各司其职、互不写对方（toggleGroupWatch/setGroupProbeKey
  //   不碰 key.watched/enabledTokenIds）。
  // intent 本身零定时器 / 零自动探测——自动探测唯一由调度回路（009/010）按全局节奏驱动；012 后关注即探测。
  // -------------------------------------------------------------------------

  /**
   * 分组关注 toggle（change 006 · TODO-S3）：写 `groupWatch[groupId].watched`（该组无 config 则以默认
   * `GroupWatchConfig` 初始化再写）。`watched` 缺省=翻转、显式传入=幂等置位。不可变迁移 + pushEvent + 落盘 + emit。
   * **不碰** `key.watched` / `enabledTokenIds`（与 key 关注并存、互不写对方，AC-5）。
   */
  toggleGroupWatch = (groupId: string, watched?: boolean): DeployToolState => {
    const current = this.state.groupWatch[groupId] ?? defaultGroupWatchConfig(groupId);
    const nextWatched = watched ?? !current.watched;

    this.state = {
      ...this.state,
      groupWatch: {
        ...this.state.groupWatch,
        [groupId]: { ...current, watched: nextWatched },
      },
    };
    this.pushEvent("info", nextWatched ? "events.groupWatchOn" : "events.groupWatchOff", {
      group: groupId,
    });
    this.emit();
    // 分组关注进持久化切片（version 1→2）→ 落盘（本片新增落盘步骤，非照抄 toggleWatch）。
    this.persistSettings();
    return this.getSnapshot();
  };

  /**
   * 分组探针配置浅合并（change 006 · TODO-S3；010/012 收口后 patch 面 = probeModel——per-group
   * `probeIntervalMs`（频率，010）与 `probeEnabled`（启停，012）均已退场：探测节奏全局配、
   * 关注即探测。该组无 config 则以默认初始化再合并。不可变迁移 + pushEvent + 落盘 + emit。
   */
  updateGroupWatchConfig = (groupId: string, patch: Partial<GroupWatchConfig>): DeployToolState => {
    const current = this.state.groupWatch[groupId] ?? defaultGroupWatchConfig(groupId);

    this.state = {
      ...this.state,
      groupWatch: {
        ...this.state.groupWatch,
        // 浅合并：未 patch 字段保留；groupId 恒为该组 key（patch 不得改 key 归属）。
        [groupId]: { ...current, ...patch, groupId },
      },
    };
    this.pushEvent("info", "events.groupProbeConfigUpdated", { group: groupId });
    this.emit();
    this.persistSettings();
    return this.getSnapshot();
  };

  /**
   * 设 / 换分组探针 key（change 006 · TODO-S4）：投影该组候选 key（`state.keys` filter by `groupId` →
   * `{ id }[]`）+ 当前 config（显式传入 `probeKeyId` 或现值）+ `probeResults[groupId].dim1.availableModels`
   * → 调 group-monitor/003 `suggestProbeKey` 算 `{ probeKeyId, probeModel }` 建议写入该组 config。
   * 该组无 config 则以默认初始化再写。不可变迁移 + pushEvent + 落盘 + emit。
   *
   * **无候选 key 组** → 求解器返 `probeKeyId:undefined`（caller 标 unprobeable、**不接 createToken**——缝合建探针
   * defer slice E）。**未探测组**（无 `probeResults[groupId]`）→ `availableModels` 投影为 undefined → `probeModel:undefined`。
   * **零 relay / 零定时器**——`suggestProbeKey` 纯函数（003 AC-6 守门）；intent 不触发探测（调度归 009/010）。
   */
  setGroupProbeKey = (groupId: string, probeKeyId?: string): DeployToolState => {
    const current = this.state.groupWatch[groupId] ?? defaultGroupWatchConfig(groupId);
    const groupKeys = this.state.keys
      .filter((key) => key.groupId === groupId)
      .map((key) => ({ id: key.id }));
    const suggestion = suggestProbeKey({
      groupId,
      groupKeys,
      // 显式传入优先作 currentConfig.probeKeyId（求解器据此判复用）；否则取现值。
      currentConfig: { probeKeyId: probeKeyId ?? current.probeKeyId },
      availableModels: this.state.probeResults[groupId]?.dim1.availableModels,
    });

    this.state = {
      ...this.state,
      groupWatch: {
        ...this.state.groupWatch,
        // 写入求解建议：probeKeyId/probeModel 无建议时落 undefined（不臆造、caller 据 undefined 标 unprobeable）。
        [groupId]: {
          ...current,
          probeKeyId: suggestion.probeKeyId,
          probeModel: suggestion.probeModel,
        },
      },
    };
    this.pushEvent("info", "events.groupProbeKeySet", { group: groupId });
    this.emit();
    this.persistSettings();
    return this.getSnapshot();
  };

  /**
   * 关注分组 id 集（change 006 · TODO-S5）：**单一真源派生**——从 `groupWatch` filter `watched===true`，
   * **不另存** `watchedGroupIds` 字段（避免 FocusState 式双写不一致，spec §3.3 第 4 条同源戒律）。
   * 纯派生、确定性、无副作用；删 `groupWatch` 某项即随之变。
   *
   * ★与当前分组目录求交集（fix 2026-06-12 幽灵关注）：`groupWatch` 持久化可能残留**已不存在**的
   * 分组条目（mock 时代 ★ 过的占位组 / 服务端已删除或改名的组）——它们在分组页不可见，却曾被
   * 计入连通汇总分母与自动探测目标（用户「关注 4 个显示 x/6」实锤）。派生时仅收当前 `state.groups`
   * 存在的组；**配置保留不剪**（分组回归即自动恢复关注——listGroups 降级 `groups=[]` 时若剪会把
   * 用户全部关注误删，故只在派生侧排除）。
   */
  watchedGroupIds = (): string[] => {
    const knownGroupIds = new Set(this.state.groups.map((group) => group.id));
    return Object.values(this.state.groupWatch)
      .filter((watch) => watch.watched && knownGroupIds.has(watch.groupId))
      .map((watch) => watch.groupId);
  };

  /**
   * 「专用探测」角色派生（change 006 · TODO-S5）：转调 group-monitor/003 `isDedicatedProbe(tokenId, groupWatch)`
   * 从探针归属派生角色（供 KeyTable 渲染角色标签；`KeySnapshot` 不加 `role` 字段）。纯派生、零副作用。
   */
  isDedicatedProbe = (tokenId: string): boolean => isDedicatedProbe(tokenId, this.state.groupWatch);

  /**
   * 真双维探测 + 落 probeResults 真源（change 004-wire-real-probe · TODO-S3/S4/G1，两 test intent 共享内核）。
   *
   * 流程：取被测 key + groupId（探针=被测 key 自身）→ **现取被测 key 明文**（注入 `resolveProbeKey`，管理鉴权，
   *   仅作局部变量、try/finally 用毕即弃）→ 调注入探测原语（dim1 过才 dim2、四态归因）产 `ProbeResult`
   *   → 不可变归并写 `probeResults[groupId]`（连通健康真源）→ **不**回填 `groups[].status`（P1-2）→ 返 `ProbeResult`。
   *
   * **探针 key 不可解析**（现取返回空串 / 现取抛错 = 无可作探针 key 或 reveal 失败）→ 以**无明文入参**调原语，
   *   由 group-monitor 短路产 `unprobeable`（零 relay、dim2=null；app-state 不手搓 ProbeResult，P2-2）。
   *
   * **凭据边界（AC-6）**：被测 key 明文只在本方法局部 `plaintext` 中 transit（→ 探测原语 → dim1/dim2 Bearer），
   *   finally 清；**绝不**拼进 message / 写 state / 写 probeResults / 入事件 / 落日志。回填与事件全字段脱敏。
   *
   * 回填由各 intent 据按钮语义做（`testKeyValidity` 回 keyValidity、`testGroupConnectivity` 回 groupRequest），
   * 但 `probeResults` 真源恒为完整 `ProbeResult`（同一原语产出，不分裂语义）。
   */
  private async runProbeForToken(
    tokenId: string,
    modelOverride?: string,
  ): Promise<{ key: KeySnapshot; result: ProbeResult; model: string }> {
    const key = this.requireKey(tokenId);
    const groupId = key.groupId;
    // per-key 探测模型回退链（change 008-watch-retirement · TODO-S1 重定义，去全局 watch.testModel 跳点）：
    // `modelOverride → key.modelLimits 首个非空 → 该组 groups[].models 首个非空 →
    //  probeResults[groupId]?.dim1.availableModels 首个非空 → 可区分错误`（不静默、不伪造）。
    const model =
      modelOverride?.trim() ||
      key.modelLimits.find((item) => item.trim().length > 0) ||
      this.state.groups
        .find((group) => group.id === groupId)
        ?.models.find((item) => item.trim().length > 0) ||
      this.state.probeResults[groupId]?.dim1.availableModels.find(
        (item) => item.trim().length > 0,
      ) ||
      "";
    if (!model) {
      throw new Error(`No probe model is available for ${tokenId}.`);
    }
    const ctx: ProbeContext = {
      server: {
        id: this.state.server.id,
        baseUrl: this.state.server.baseUrl,
        userId: this.state.server.userId,
        accessTokenRef: this.state.server.accessTokenRef,
      },
      resolveSecret: this.resolveSecret,
      // 修真机 CORS：真实 app 走 plugin-http fetch（绕 webview CORS）；非 Tauri 回落 globalThis.fetch。
      // 测试注入 fake resolveProbeKey/createProbeClient 时不读此 fetch（对其透明）。
      fetch: resolveRuntimeFetch(),
      // 全局请求超时（watch.timeoutMs）：getTokenKey 现取 / dim1 / dim2 同口径。
      timeoutMs: this.state.watch.timeoutMs,
    };

    // 现取被测 key 明文（仅 transit、用毕即弃）。现取返回空串 / 抛错 → 无可作探针 key → unprobeable。
    let plaintext: string | undefined;
    try {
      try {
        const revealed = await this.resolveProbeKey(ctx, tokenId);
        plaintext = revealed.length > 0 ? revealed : undefined;
      } catch {
        // reveal 失败（getTokenKey 鉴权/网络/token 不存在）：不伪造「通」、不冤判组路由——
        // 以无明文入参让原语短路产 unprobeable（零 relay、可测真缺口）。错误细节不入产出物（脱敏铁律）。
        plaintext = undefined;
      }

      const probeInput: ProbeGroupConnectivityInput = {
        groupId,
        probeKeyId: tokenId,
        probeKeyPlaintext: plaintext,
        model,
      };
      const deps: ProbeDeterminismDeps = { now: this.now };
      // 全局超时同时覆盖 dim1 与 dim2（fix 2026-06-12：原先 dim1 未传超时、走 client 默认 10s）。
      const timeouts: ProbeTimeouts = {
        dim1TimeoutMs: this.state.watch.timeoutMs,
        dim2TimeoutMs: this.state.watch.timeoutMs,
      };
      const result = await this.probeConnectivity(
        probeInput,
        this.createProbeClient(ctx),
        deps,
        timeouts,
      );

      // 落 probeResults 真源（不可变归并，仅替换该 groupId 子树；其余引用稳定、浅比较友好）。
      this.state = {
        ...this.state,
        probeResults: { ...this.state.probeResults, [groupId]: result },
      };
      return { key, result, model };
    } finally {
      // 凭据边界：明文用毕即弃（覆写局部引用，杜绝 finally 之后任何路径误用/泄露）。
      plaintext = undefined;
    }
  }

  private probeTokenForGroup(groupId: string): string | undefined {
    const groupKeys = this.state.keys.filter((key) => key.groupId === groupId);
    const configured = this.state.groupWatch[groupId]?.probeKeyId;
    if (configured && groupKeys.some((key) => key.id === configured)) return configured;
    return groupKeys[0]?.id;
  }

  /**
   * per-group 探测模型回退链（change 008-watch-retirement · TODO-S1 重定义，去全局 watch.testModel 跳点）：
   * `groupWatch[groupId].probeModel → 该组 groups[].models 首个非空 →
   *  probeResults[groupId]?.dim1.availableModels 首个非空 → 可区分错误`。
   * 全局测试模型概念退场（被每组 probeModel 取代，brainstorm 决策 5）；末位 availableModels 兜底
   * 缓解「无模型组报错率上升」（change §8 风险 1）。
   */
  private probeModelForGroup(groupId: string): string {
    const configured = this.state.groupWatch[groupId]?.probeModel?.trim();
    if (configured) return configured;
    const groupModel = this.state.groups
      .find((group) => group.id === groupId)
      ?.models.find((model) => model.trim().length > 0);
    if (groupModel) return groupModel;
    const probedModel = this.state.probeResults[groupId]?.dim1.availableModels.find(
      (model) => model.trim().length > 0,
    );
    if (probedModel) return probedModel;
    throw new Error(`No probe model is available for group ${groupId}.`);
  }

  private writeGroupConnectivityResult(
    tokenId: string,
    key: KeySnapshot,
    result: ProbeResult,
    model: string,
  ): DeployToolState {
    const status: GroupConnectivityStatus = result.dim2 ? dim2ToGroupConnectivity(result.dim2) : "unknown";

    this.state = {
      ...this.state,
      keys: this.state.keys.map((item) =>
        item.id === tokenId
          ? {
              ...item,
              health: {
                ...item.health,
                groupRequest: {
                  dimension: "group-real-request",
                  tokenId,
                  groupId: item.groupId,
                  status,
                  checkedAt: result.checkedAt,
                  latencyMs: result.dim2?.latencyMs,
                  model,
                  message: result.message,
                },
              },
            }
          : item,
      ),
    };
    this.pushEvent(eventLevelForGroup(status), "events.groupRequestResult", { name: key.name, status }, tokenId);
    this.emit();
    // change 007 · TODO-S2：探测共享写出口落缓存（change-review P2-2）——本方法被
    // `testGroupConnectivity` / `testGroupProbe` / `testWatchedGroupConnectivity`（批量）共用，
    // 挂这里即覆盖全部 dim2 回灌路径；批量场景靠独立串行队列合并背压，不逐 key 重复 IO。
    this.persistRuntimeCache();
    return this.getSnapshot();
  }

  /**
   * 测被测 key 有效性（change 004-wire-real-probe · TODO-S3）：真双维探测 → 落 probeResults →
   * 用 `dim1ToKeyValidity` 回填被测 key `health.keyValidity` → emit。签名异步（接现取 + 异步探针）。
   */
  testKeyValidity = async (tokenId: string): Promise<DeployToolState> => {
    const { key, result } = await this.runProbeForToken(tokenId);
    const status = dim1ToKeyValidity(result.dim1);

    this.state = {
      ...this.state,
      keys: this.state.keys.map((item) =>
        item.id === tokenId
          ? {
              ...item,
              health: {
                ...item.health,
                keyValidity: {
                  dimension: "key-validity",
                  tokenId,
                  status,
                  checkedAt: result.checkedAt,
                  latencyMs: result.dim1.latencyMs,
                  message: result.message,
                },
              },
            }
          : item,
      ),
    };
    this.pushEvent(eventLevelForKeyValidity(status), "events.keyValidityResult", { name: key.name, status }, tokenId);
    this.emit();
    // change 007 · TODO-S2：dim1 回填写出口落缓存（probeResults + live keyHealth；
    // 与 writeGroupConnectivityResult 并列的另一探测共享写点，fire-and-forget、失败不阻断）。
    this.persistRuntimeCache();
    return this.getSnapshot();
  };

  /**
   * 测被测 key 所在组真实连通（change 004-wire-real-probe · TODO-S4）：真双维探测 → 落 probeResults →
   * 用 `dim2ToGroupConnectivity` 回填被测 key `health.groupRequest` → emit。签名异步。
   *
   * dim1 未过（`probe-key-invalid`）或 `unprobeable` 时 `dim2=null`（dim2 未执行）→ groupRequest 标 `unknown`
   * （不冤判组路由挂，default 见 change §9）。`groups[].status` 不被回填（P1-2）。
   */
  testGroupConnectivity = async (tokenId: string): Promise<DeployToolState> => {
    const { key, result, model } = await this.runProbeForToken(tokenId);
    return this.writeGroupConnectivityResult(tokenId, key, result, model);
  };

  testGroupProbe = async (groupId: string): Promise<DeployToolState> => {
    const tokenId = this.probeTokenForGroup(groupId);
    if (!tokenId) throw new Error(`分组 ${groupId} 没有可用于检测的探针 key。`);
    const model = this.probeModelForGroup(groupId);
    const { key, result, model: actualModel } = await this.runProbeForToken(tokenId, model);
    return this.writeGroupConnectivityResult(tokenId, key, result, actualModel);
  };

  applyToClient = (client: ClientKind, tokenId?: string): ClientApplyPlan => {
    const selectedTokenId = tokenId ?? this.state.clients[client].appliedTokenId;
    if (!selectedTokenId) {
      throw new Error(`No token selected for ${client}.`);
    }

    const key = this.requireKey(selectedTokenId);
    const plan = buildClientApplyPlan({
      client,
      key,
      state: this.state,
      paths: this.paths,
    });
    const at = this.isoNow();

    this.state = {
      ...this.state,
      clients: {
        ...this.state.clients,
        [client]: {
          ...this.state.clients[client],
          appliedTokenId: key.id,
          providerName: client === "codex" ? "deploy-api" : this.state.clients[client].providerName,
          configPath: plan.configPath,
          lastAppliedAt: at,
          restartRequired: plan.restartRequired,
        },
      },
      backups: [
        ...this.state.backups,
        {
          id: `backup_${client}_${at}`,
          client,
          sourcePath: plan.configPath,
          backupPath: plan.backupPath,
          createdAt: at,
          reason: `apply ${key.name} to ${client}`,
        },
      ],
    };

    this.pushEvent(
      client === "codex" ? "warn" : "ok",
      // 重启提示拆独立键（TODO-S2 裁定取「拆 events.applyPlanPreparedRestart」分支——zh/en 文案完整成句，
      // 避免模板内嵌条件片段）。
      plan.restartRequired ? "events.applyPlanPreparedRestart" : "events.applyPlanPrepared",
      { name: key.name, client },
      key.id,
    );
    this.emit();
    return plan;
  };

  pauseMonitor = (paused = true): DeployToolState => {
    this.state = this.withWatchConfig({ paused });
    this.pushEvent(paused ? "warn" : "info", paused ? "events.monitorPaused" : "events.monitorResumed");
    this.emit();
    // 总闸状态持久化（settings v4）：重启后保持用户的暂停决定（调度回路按恢复值跑/不跑）。
    this.persistSettings();
    return this.getSnapshot();
  };

  updateWatchConfig = (patch: Partial<WatchConfig>): DeployToolState => {
    this.state = this.withWatchConfig(patch);
    this.pushEvent("info", "events.watchSettingsUpdated");
    this.emit();
    // 额度阈值 / autoStart 等 watch 设置变更 → 落盘非密切片（fix 设置不持久化）。
    this.persistSettings();
    return this.getSnapshot();
  };

  updateServerProfile = (patch: Partial<ServerProfile>): DeployToolState => {
    this.state = {
      ...this.state,
      server: {
        ...this.state.server,
        ...patch,
      },
    };
    this.pushEvent("info", "events.serverProfileUpdated");
    this.emit();
    // 连接配置（baseUrl/userId/accessTokenRef 指针）变更 → 落盘（accessTokenRef 是 secure: 指针，绝无明文）。
    this.persistSettings();
    return this.getSnapshot();
  };

  updateClientConfigPath = (client: ClientKind, configPath: string): DeployToolState => {
    this.paths[client].configPath = configPath;
    this.state = {
      ...this.state,
      clients: {
        ...this.state.clients,
        [client]: {
          ...this.state.clients[client],
          configPath,
        },
      },
    };
    this.pushEvent("info", "events.clientPathUpdated", { client });
    this.emit();
    // 客户端配置路径变更 → 落盘。
    this.persistSettings();
    return this.getSnapshot();
  };

  /**
   * 批量测关注分组连通（change 008-watch-retirement · TODO-S2 改源，§3.A.2「测试关注分组」意图）。
   *
   * **改源（brainstorm 决策 3，监控单元收口为分组）**：由「遍历 `key.watched` 的 keys、对各自分组探测」
   * 改为「遍历 `watchedGroupIds()`（`groupWatch` 单一真源派生）逐组探测」——`key.watched`（额度关注）
   * 不再影响目标集。触发面（快捷键 `t` / tray test_watched / KeysPage / Overview 的 onQuickTest）签名与
   * fire-and-forget 消费形态零改（`(): Promise<...>`）。
   *
   * 逐组口径（change-review P1-1/P1-2 钉死）：
   *  - 探针 = 既有 `probeTokenForGroup`（`groupWatch[groupId].probeKeyId` ?? 该组挂的 key 确定性首个）；
   *    **不**引入 `suggestProbeKey` 到快测路径（那是 `setGroupProbeKey` 配置时建议用）。
   *  - **无任何候选探针的组** → 004 既有「无明文入参短路产 unprobeable」路径（`writeUnprobeableGroupResult`，
   *    零 relay、不抛错、不中断批量）——**不是** `testGroupProbe` 的抛错语义（那是单组手动意图）。
   *  - 单组探测失败（含选模型可区分错误）逐组 catch 隔离，不影响其余组。
   *  - `watchedGroupIds()` 为空 → **no-op + 一条 info 事件**（引导去分组页 ★ 关注，文案 i18n 随 UI 语言）；
   *    零 relay、零探测原语调用、不抛错（§3.A.1 空态行为）。
   *
   * 串行 `await` 保事件/广播顺序确定；写出口共用 `writeGroupConnectivityResult`（007 runtime-cache
   * 落盘写点自动保持）。
   */
  testWatchedGroupConnectivity = async (): Promise<DeployToolState> => {
    const groupIds = this.watchedGroupIds();
    if (groupIds.length === 0) {
      // change 011：去 translate-at-push——结构化键入流，渲染期按当前语言翻译（历史随语言切换跟随）。
      this.pushEvent("info", "events.noWatchedGroups");
      this.emit();
      return this.getSnapshot();
    }

    for (const groupId of groupIds) {
      try {
        const tokenId = this.probeTokenForGroup(groupId);
        if (!tokenId) {
          await this.writeUnprobeableGroupResult(groupId);
          continue;
        }
        const model = this.probeModelForGroup(groupId);
        const { key, result, model: actualModel } = await this.runProbeForToken(tokenId, model);
        this.writeGroupConnectivityResult(tokenId, key, result, actualModel);
      } catch {
        // 逐组隔离：单组失败只记一条已脱敏事件，绝不中断其余组（错误细节不入产出物，脱敏铁律）。
        this.pushEvent("fail", "events.watchedGroupTestFailed", { group: groupId });
        this.emit();
      }
    }

    return this.getSnapshot();
  };

  /**
   * 无候选探针组的批量短路落点（change 008-watch-retirement · TODO-S2）。
   *
   * 以**无明文入参**直调注入探测原语（004 既有短路：`probeKeyPlaintext: undefined` → group-monitor
   * 产 `unprobeable`、`dim2=null`、**零 relay / 零额度**），把结果落 `probeResults[groupId]` 真源 +
   * 事件 + 广播 + runtime-cache 落盘——与 `writeGroupConnectivityResult` 共享出口语义对齐
   * （该方法要求被测 key 回填面，无候选 key 的组走本落点；007 写点同样触发）。
   * `probeKeyId` 落空串（models.ts `ProbeResult.probeKeyId` 注：unprobeable 时为本应用 id 或空串）。
   */
  private async writeUnprobeableGroupResult(groupId: string): Promise<void> {
    const ctx: ProbeContext = {
      server: {
        id: this.state.server.id,
        baseUrl: this.state.server.baseUrl,
        userId: this.state.server.userId,
        accessTokenRef: this.state.server.accessTokenRef,
      },
      resolveSecret: this.resolveSecret,
      fetch: resolveRuntimeFetch(),
      timeoutMs: this.state.watch.timeoutMs,
    };
    const result = await this.probeConnectivity(
      // 无候选探针：probeKeyPlaintext=undefined → 原语短路产 unprobeable（model 在短路分支不消费，传空串）。
      { groupId, probeKeyId: "", probeKeyPlaintext: undefined, model: "" },
      this.createProbeClient(ctx),
      { now: this.now },
      { dim1TimeoutMs: this.state.watch.timeoutMs, dim2TimeoutMs: this.state.watch.timeoutMs },
    );

    this.state = {
      ...this.state,
      probeResults: { ...this.state.probeResults, [groupId]: result },
    };
    this.pushEvent("warn", "events.groupUnprobeable", { group: groupId });
    this.emit();
    // change 007 写点：与 writeGroupConnectivityResult 对齐的探测写出口落 runtime-cache。
    this.persistRuntimeCache();
  }

  // -------------------------------------------------------------------------
  // 监控调度回路（slice D 落地 · brainstorm 2026-06-12 决策）
  //
  // 一个调度器、两层节奏（010 节奏简化后）：
  //   - 全局读快照回路：**固定 30s**（`QUOTA_REFRESH_INTERVAL_MS`）自动 `loadFromServer`
  //     （余额/keys/消耗 + 倍率随之；管理接口、不耗模型额度，故固定不可配）；
  //   - 分组探测回路：每个 **已关注**（`watchedGroupIds()`）分组按**全局** `watch.probeIntervalMs`
  //     （默认 60s，设置页可配）统一节奏自动双维探测（dim2 耗额度；012 后关注即探测、无 per-group 启停）。
  //
  // 总闸语义：`watch.paused` 只停**自动**回路（本调度器整体跳 tick）；手动按钮（刷新/探测/立即探测）
  // 不受影响。未配置连接（baseUrl / accessTokenRef 任一为空）→ 零自动请求（不刷事件噪音）。
  //
  // 防踩踏：tick 内**串行**执行 + `schedulerBusy` 重入闸（上一轮未完不开新轮）——多分组同时到期也只会
  // 依次探测，不并发打挂后端；启动即基线（首轮自动动作发生在「一个完整间隔」之后，启动期零额度消耗，
  // 首拉由 App 启动流程的 `loadFromServer` 负责）。
  //
  // 仅主窗实例启动（App 守卫 isTrayView）——托盘窗是独立 service 实例，双跑会双倍耗额度。
  // -------------------------------------------------------------------------

  /** 真实定时器句柄（仅 start/stop 持有；测试直调 `runSchedulerCycle` 不触定时器）。 */
  private schedulerHandle: ReturnType<typeof setInterval> | null = null;
  /** 重入闸：上一轮 cycle（含串行探测）未完不开新轮。 */
  private schedulerBusy = false;
  /** 上次自动读快照时刻（epoch ms；start 时基线为当下）。 */
  private lastAutoRefreshAt = 0;
  /** 每组上次自动探测时刻（epoch ms；start / 首见时基线为当下——首轮在一个完整间隔之后）。 */
  private lastAutoProbeAt: Record<string, number> = {};

  /**
   * 启动调度回路（幂等：已启动则 no-op）。基线 = 当下（注入 now()）——启动后第一轮自动刷新/探测
   * 发生在各自间隔之后，避免每次开 app 即耗一轮额度（首拉归 App 启动流程）。
   */
  startMonitorScheduler = (): void => {
    if (this.schedulerHandle !== null) return;
    const baseline = this.now().getTime();
    this.lastAutoRefreshAt = baseline;
    this.lastAutoProbeAt = {};
    for (const groupId of this.watchedGroupIds()) {
      this.lastAutoProbeAt[groupId] = baseline;
    }
    this.schedulerHandle = setInterval(() => {
      void this.runSchedulerCycle();
    }, SCHEDULER_TICK_MS);
  };

  /** 停止调度回路（App 卸载清理；幂等）。 */
  stopMonitorScheduler = (): void => {
    if (this.schedulerHandle === null) return;
    clearInterval(this.schedulerHandle);
    this.schedulerHandle = null;
  };

  /**
   * 单轮调度判定 + 执行（公开供测试直调，注入 now() 全确定性、不依赖真实定时器）。
   * 闸序：重入闸 → paused 总闸 → 连接配置闸 → 到期判定（全局刷新先于分组探测；组间串行）。
   * 单组失败逐组 catch 隔离（与 testWatchedGroupConnectivity 同纪律），绝不中断其余组/后续轮。
   */
  runSchedulerCycle = async (): Promise<void> => {
    if (this.schedulerBusy) return;
    if (this.state.watch.paused) return;
    if (!this.state.server.baseUrl || !this.state.server.accessTokenRef) return;

    this.schedulerBusy = true;
    try {
      const nowMs = this.now().getTime();

      // 全局读快照回路（额度/密钥/倍率）：固定 30s（QUOTA_REFRESH_INTERVAL_MS，管理接口不耗模型额度）。
      // `lastAutoRefreshAt === 0` = 未基线（未经 start 直调 cycle 的兜底）→ 首轮只基线、不立即爆发。
      const refreshDue =
        this.lastAutoRefreshAt !== 0 &&
        nowMs - this.lastAutoRefreshAt >= QUOTA_REFRESH_INTERVAL_MS;
      if (this.lastAutoRefreshAt === 0 || refreshDue) {
        this.lastAutoRefreshAt = nowMs;
      }
      if (refreshDue) {
        try {
          await this.loadFromServer();
        } catch {
          // loadFromServer 自含错误态；此处兜底防意外抛出击穿调度循环。
        }
      }

      // 分组探测回路：仅已关注（012 后关注即探测，无 per-group 启停）；按**全局** watch.probeIntervalMs
      // 统一节奏（010：per-group 频率退场）；到期判定仍 per-group 计时（新关注的组不打断其他组节拍）；串行执行。
      for (const groupId of this.watchedGroupIds()) {
        const last = this.lastAutoProbeAt[groupId];
        if (last === undefined) {
          // 运行期新关注的组：首见基线（第一轮自动探测在一个完整间隔之后）。
          this.lastAutoProbeAt[groupId] = nowMs;
          continue;
        }
        if (nowMs - last < this.state.watch.probeIntervalMs) continue;
        this.lastAutoProbeAt[groupId] = nowMs;
        try {
          const tokenId = this.probeTokenForGroup(groupId);
          if (!tokenId) {
            await this.writeUnprobeableGroupResult(groupId);
            continue;
          }
          const model = this.probeModelForGroup(groupId);
          const { key, result, model: actualModel } = await this.runProbeForToken(tokenId, model);
          this.writeGroupConnectivityResult(tokenId, key, result, actualModel);
        } catch {
          // 逐组隔离：单组失败只记一条已脱敏事件，不中断其余组（与批量快测同纪律）。
          this.pushEvent("fail", "events.scheduledProbeFailed", { group: groupId });
          this.emit();
        }
      }
    } finally {
      this.schedulerBusy = false;
    }
  };

  private withWatchConfig(patch: Partial<WatchConfig>): DeployToolState {
    // 010 节奏简化：可配节奏只剩全局探测频率（额度刷新固定 30s 常量，不在 WatchConfig）。
    const probeIntervalMs = patch.probeIntervalMs ?? this.state.watch.probeIntervalMs;
    if (!Number.isInteger(probeIntervalMs) || probeIntervalMs < MIN_PROBE_INTERVAL_MS) {
      throw new Error(`Probe interval must be an integer >= ${MIN_PROBE_INTERVAL_MS}ms.`);
    }
    const timeoutMs = patch.timeoutMs ?? this.state.watch.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000) {
      throw new Error("Timeout must be an integer >= 1000ms.");
    }
    const quotaThresholds = patch.quotaThresholds ?? this.state.watch.quotaThresholds;
    if (
      !Number.isFinite(quotaThresholds.redUsd) ||
      !Number.isFinite(quotaThresholds.yellowUsd) ||
      quotaThresholds.redUsd < 0 ||
      quotaThresholds.yellowUsd < 0 ||
      quotaThresholds.redUsd > quotaThresholds.yellowUsd
    ) {
      throw new Error("Quota dollar thresholds must be positive and red must be <= yellow.");
    }
    // change 011：事件日志保留策略校验（整数 + 钉死区间；非法值可区分错误拒绝、state 不污染）。
    const logMaxEntries = patch.logMaxEntries ?? this.state.watch.logMaxEntries;
    if (
      !Number.isInteger(logMaxEntries) ||
      logMaxEntries < LOG_MAX_ENTRIES_BOUNDS.min ||
      logMaxEntries > LOG_MAX_ENTRIES_BOUNDS.max
    ) {
      throw new Error(
        `Log max entries must be an integer in [${LOG_MAX_ENTRIES_BOUNDS.min}, ${LOG_MAX_ENTRIES_BOUNDS.max}].`,
      );
    }
    const logMaxAgeDays = patch.logMaxAgeDays ?? this.state.watch.logMaxAgeDays;
    if (
      !Number.isInteger(logMaxAgeDays) ||
      logMaxAgeDays < LOG_MAX_AGE_DAYS_BOUNDS.min ||
      logMaxAgeDays > LOG_MAX_AGE_DAYS_BOUNDS.max
    ) {
      throw new Error(
        `Log max age days must be an integer in [${LOG_MAX_AGE_DAYS_BOUNDS.min}, ${LOG_MAX_AGE_DAYS_BOUNDS.max}].`,
      );
    }

    return {
      ...this.state,
      watch: {
        ...this.state.watch,
        ...patch,
        probeIntervalMs,
        timeoutMs,
        quotaThresholds,
        logMaxEntries,
        logMaxAgeDays,
      },
    };
  }

  getSummary = (): SummaryMetrics => {
    // 连通汇总按**已关注分组**的探测归因计（2026-06-12 收口；per-key groupRequest 不再作汇总单位）。
    const watchedGroupIds = this.watchedGroupIds();
    const connectivity = watchedGroupIds.reduce<SummaryMetrics["connectivity"]>(
      (summary, groupId) => {
        summary[connectivityBucketForAttribution(this.state.probeResults[groupId]?.attribution)] += 1;
        return summary;
      },
      { ok: 0, warn: 0, fail: 0, unknown: 0 },
    );
    const finiteKeys = this.state.keys.filter((key) => key.usage.totalTokens !== null);
    const usedTokens = this.state.keys.reduce((sum, key) => sum + key.usage.usedTokens, 0);
    const totalTokens = finiteKeys.reduce((sum, key) => sum + (key.usage.totalTokens ?? 0), 0);

    // 账户「钱」三 tile（change 001 · TODO-S3）：有真实账户余额（live）时用**账户级权威余额**，
    // 否则回落逐 key 合计（mock 占位初值）。账户余额是工具的权威「钱」口径，逐 key 合计仅为 mock 兜底。
    const money = this.summaryMoney();

    return {
      totalKeys: this.state.keys.length,
      watchedKeys: this.state.keys.filter((key) => key.watched).length,
      watchedGroups: watchedGroupIds.length,
      availableKeys: this.state.keys.filter((key) => key.health.keyValidity.status === "valid").length,
      usedTokens,
      totalTokens: finiteKeys.length > 0 ? totalTokens : null,
      usedQuotaUsd: money.usedQuotaUsd,
      totalQuotaUsd: money.totalQuotaUsd,
      remainingUsd: money.remainingUsd,
      connectivity,
    };
  };

  /**
   * 账户「钱」三值派生（change 001 · TODO-S3）。
   * 优先真实账户余额（`state.balance`，来自 `/api/user/self`）——账户级权威；无则回落逐 key 合计（mock 占位）。
   * `unlimitedQuota` 时 remaining/total 为 null（无限额度不显「钱」总额，与既有口径一致）。
   */
  private summaryMoney(): Pick<SummaryMetrics, "usedQuotaUsd" | "totalQuotaUsd" | "remainingUsd"> {
    const balance = this.state.balance;
    if (balance) {
      const usedQuotaUsd = Number(balance.usedUsd.toFixed(2));
      if (balance.unlimitedQuota || balance.remainingUsd === null) {
        return { usedQuotaUsd, totalQuotaUsd: null, remainingUsd: null };
      }
      const remainingUsd = Number(balance.remainingUsd.toFixed(2));
      return {
        usedQuotaUsd,
        totalQuotaUsd: Number((balance.usedUsd + balance.remainingUsd).toFixed(2)),
        remainingUsd,
      };
    }

    // 回落：逐 key 合计（mock 占位初值，无真实余额时）。
    const finiteQuotaKeys = this.state.keys.filter(
      (key) => !key.usage.unlimitedQuota && key.usage.remainQuota !== null,
    );
    if (finiteQuotaKeys.length === 0) {
      return { usedQuotaUsd: null, totalQuotaUsd: null, remainingUsd: null };
    }
    const usedQuotaUsd = finiteQuotaKeys.reduce((sum, key) => sum + usedUsdForUsage(key.usage), 0);
    const totalQuotaUsd = finiteQuotaKeys.reduce((sum, key) => sum + (totalUsdForUsage(key.usage) ?? 0), 0);
    const remainingUsd = finiteQuotaKeys.reduce((sum, key) => sum + (remainingUsdForUsage(key.usage) ?? 0), 0);
    return {
      usedQuotaUsd: Number(usedQuotaUsd.toFixed(2)),
      totalQuotaUsd: Number(totalQuotaUsd.toFixed(2)),
      remainingUsd: Number(remainingUsd.toFixed(2)),
    };
  }

  private requireKey(tokenId: string): KeySnapshot {
    const key = this.state.keys.find((item) => item.id === tokenId);
    if (!key) {
      throw new Error(`Unknown token: ${tokenId}`);
    }
    return key;
  }

  private syncClientPaths() {
    this.state = {
      ...this.state,
      clients: {
        claude: {
          ...this.state.clients.claude,
          configPath: this.paths.claude.configPath,
        },
        codex: {
          ...this.state.clients.codex,
          configPath: this.paths.codex.configPath,
        },
      },
    };
  }

  /**
   * 结构化事件入流（change 011-event-log-system · TODO-S4 改签名）：`(level, message)` →
   * `(level, messageKey, params?, tokenId?)`——push 时**不渲染**任何串，显示期 formatEventMessage
   * 按当前语言翻译插值（历史随语言切换整体跟随，AC-1）。
   * 裁剪：旧「封顶 50」改 `applyLogRetention`（logMaxEntries ∧ logMaxAgeDays 先到先裁，决策 4）。
   * 持久化：push 即经独立队列 fire-and-forget 落 `event-log.json`（单一写出口，所有调用点自动覆盖）。
   */
  private pushEvent(
    level: EventLogEntry["level"],
    messageKey: string,
    params?: Record<string, string | number>,
    tokenId?: string,
  ) {
    const at = this.isoNow();
    // 中毒防御（review 011 P2-1）：字符串参数入条目前先过全系统脱敏真源 redactSecret——上游漏脱敏 /
    // 用户给 key 起了形如凭据的名字（"sk-foo"）时，单条污染不会让 fail-closed 断言长期阻断**全部**
    // 后续落盘（assertNoPlaintextEventLog 仍作最终闸，纵深不变）。
    const sanitizedParams =
      params === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(params).map(([key, value]) => [
              key,
              typeof value === "string" ? redactSecret(value) : value,
            ]),
          );
    this.state = {
      ...this.state,
      events: applyLogRetention(
        [
          {
            // change 005 · TODO-S3：id 由违约的 `evt_${events.length+1}_${at}`（数组长度作 id，违 spec §3.3
            // 第 13 条——删中间项长度回退撞历史 id / 同毫秒连发撞 id）改为注入单调序号铸 `evt-<seq>-<now>`。
            id: this.mintId("evt"),
            at,
            level,
            messageKey,
            params: sanitizedParams,
            tokenId,
          },
          ...this.state.events,
        ],
        this.state.watch,
        this.now(),
      ),
    };
    this.persistEventLog();
  }

  /**
   * 清空事件日志 intent（change 011 · TODO-S4 / 决策 6）：清空后留一条 `events.logCleared` 审计条目
   * （操作本身可追溯，日志页永不「凭空无史」）+ emit + 落盘。
   */
  clearEventLog = (): DeployToolState => {
    this.state = {
      ...this.state,
      events: [
        {
          id: this.mintId("evt"),
          at: this.isoNow(),
          level: "info",
          messageKey: "events.logCleared",
        },
      ],
    };
    this.emit();
    this.persistEventLog();
    return this.getSnapshot();
  };

  private isoNow() {
    return this.now().toISOString();
  }

  /**
   * 铸本地新生实体稳定 id（change 005 · TODO-S2/S3，遵 spec §3.3 第 13 条）：`<prefix>-<seq>-<now>`，
   * `seq` 取注入单调序号源（永不复用、与数组长度解耦）、`now` 取注入时钟。
   * 用于 `pushEvent`（`evt-`）与 `ratio-change` 事件（`rce-`），二者共用同一单调序号、口径单一。
   */
  private mintId(prefix: string): string {
    return `${prefix}-${this.idGen()}-${this.isoNow()}`;
  }

  private emit() {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
