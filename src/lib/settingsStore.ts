/**
 * 用户设置持久化层（fix「设置不持久化」）。
 *
 * 根因：`DeployToolState`（stateService.ts）是**运行期内存态**——每次启动用 mock 默认初值、从不落盘，
 * 故重启后连接配置（baseUrl/userId）、主题、语言、额度阈值、客户端路径、自启全丢、要重填。
 * token 明文本身在 OS keychain（credentialStore）已持久；本片只补**非密设置 + secretRef 指针**的落盘/恢复。
 *
 * 设计取向：
 *  - **可注入持久化层**（`SettingsStorePort`）：生产用 Tauri store 插件（`createTauriSettingsStore`），
 *    测试注入内存替身（`createInMemorySettingsStore`）——单测不触真实 store 插件 / 不触真实 invoke。
 *  - **静态 import** `@tauri-apps/plugin-store`（非动态）：缺包在 `tsc && vite build` 期即暴露解析失败
 *    （沿用 runtimeFetch.ts / opener 既有约定）。模块顶层仅**绑定** `storeLoad`、**不调用**——
 *    浏览器/测试加载本模块无副作用，只有真在 Tauri 运行时才会 `load()`。
 *  - 复用既有 `isTauriRuntime` 判定口径（`__TAURI_INTERNALS__` / `__TAURI__`，同 runtimeFetch/credentialStore/App）。
 *
 * **安全铁律（最高优先）**：持久化 JSON **绝不含明文 token / 完整 Key**。
 *  - 只存 `accessTokenRef`（一个 `secure:<ns>/<id>` 指针，或空串）+ 非密设置；
 *  - 落盘前 `assertNoPlaintextSettings` **强制断言**：accessTokenRef 必须为空或带 `secure:` 前缀（绝非裸 token），
 *    且序列化后无 `Bearer `/`sk-` 明文哨兵。断言失败即抛、**绝不落盘**（fail-closed，杜绝静默泄露）。
 */

import { load as storeLoad, type Store } from "@tauri-apps/plugin-store";
import { SECURE_PREFIX } from "./credentialStore";
import type { ThemeMode, Locale } from "./i18n";
import { defaultLocale } from "./i18n";
import type { ClientKind, DeployToolState, GroupWatchConfig, ServerProfile } from "./models";
import { isTauriRuntime } from "./runtime";

// ---------------------------------------------------------------------------
// 持久化切片形状（DeployToolState 的可序列化、非密子集 + UI 偏好）
// ---------------------------------------------------------------------------

/**
 * 当前持久化切片版本。首启 / **未来版本** / 损坏 → 走默认（记日志）；旧版本（>=1 且 <=当前）经
 * `parsePersistedSettings` **向后兼容读**（公共字段照常回灌、新字段按版本可选兼容读，绝不因新字段缺失弃整片）。
 *
 * **version 1→2（change 006-group-watch-state）**：新增可选持久化字段 `groupWatch`。1→2 是**向后兼容**演进
 * （非破坏）——v1 切片公共连接配置 / theme / 阈值 / 客户端路径完整保留、`groupWatch` 缺省回落 `{}`。
 * （历史教训：旧实现 `if (v.version !== VERSION) return null` 会让 bump version 后 v1 用户连接配置被整片清空，
 * 数据丢失级回归——本片改为向后兼容读，见 `parsePersistedSettings`。）
 * **version 3→4（fix 2026-06-12 全局超时 + 调度回路落地；同日 010 节奏简化修订）**：新增可选字段
 * `timeoutMs`（全局请求超时，默认 60s）、`probeIntervalMs`（全局分组探测频率，默认 60s）、`paused`
 * （调度总闸状态）。同款向后兼容读——旧切片缺失即回落默认；曾短暂存在的 `refreshIntervalMs`
 * （额度刷新频率，已固定 30s 退场）与 groupWatch 条目内的 per-group `probeIntervalMs` 在读入时被忽略/剥除。
 */
export const PERSISTED_SETTINGS_VERSION = 4;

/** store 文件名（落在 Tauri `app_data_dir`，与 keychain 物理隔离）。 */
export const SETTINGS_STORE_PATH = "settings.json";

/** store 内承载整个切片的单一 key。 */
export const SETTINGS_STORE_KEY = "userSettings";

/** Browser-dev fallback key. Tauri production still uses app_data_dir/settings.json. */
export const SETTINGS_BROWSER_STORAGE_KEY = "deploy-newapi-tool.settings";

/**
 * 连接配置的**安全子集**（ServerProfile 的非密字段 + secretRef 指针）。
 * `accessTokenRef` 是 `secure:<ns>/<id>` 指针或空串——**绝非明文 token**（明文只在 keychain）。
 * 刻意省略 `lastVerifiedAt`（运行态时间戳，非用户设置，恢复后由真实探活重置）。
 */
export interface PersistedServerProfile {
  id: string;
  displayName: string;
  baseUrl: string;
  userId: string;
  /** keychain 条目指针（`secure:` 前缀）或空串。**永不含明文**——落盘前 assert 强制。 */
  accessTokenRef: string;
}

/** 额度「钱」阈值（红/黄），与 `WatchConfig.quotaThresholds` 同义。 */
export interface PersistedQuotaThresholds {
  redUsd: number;
  yellowUsd: number;
}

/** 客户端配置路径（claude/codex），与 `clients[kind].configPath` 同义。 */
export type PersistedClientPaths = Record<ClientKind, string>;

/**
 * 持久化的分组关注 / 探针配置（change 006-group-watch-state · TODO-P1）。
 * = `GroupWatchConfig` 全字段（全 id / bool / number / string、**无凭据**——`probeKeyId` 是 token id 引用、
 * 非明文 / 非 secretRef，过 `assertNoPlaintextSettings` 现有哨兵兜底）。
 */
export type PersistedGroupWatchConfig = GroupWatchConfig;

/**
 * 持久化切片（DeployToolState 的可序列化、非密子集 + UI 偏好）。带 `version` 守护首启/版本迁移。
 *
 * **持久化**：连接配置（baseUrl/userId/accessTokenRef—全安全字段，无明文）+ UI 偏好（theme/language）+
 *   额度阈值（red/yellow）+ 客户端配置路径（claude/codex）+ 自启 flag。
 * **不持久化**（运行态、每次拉取/重置）：balance/keys/spend 实时读快照、loadState/lastLoadError、events、
 *   groups/backups、lastRefreshedAt、watch 的非设置运行字段（paused 等运行态不落盘）。
 */
export interface PersistedSettings {
  version: number;
  server: PersistedServerProfile;
  /** UI 主题（dark/light）。此前从不落盘——重启即丢，本片补持久化。 */
  theme: ThemeMode;
  /** UI 语言（en/zh）。localeBridge 另有 localStorage 快路径做跨窗口实时同步；此处记录权威落盘值。 */
  language: Locale;
  quotaThresholds: PersistedQuotaThresholds;
  clientPaths: PersistedClientPaths;
  /** 开机自启 flag，与 `WatchConfig.autoStart` 同义。 */
  autoStart: boolean;
  /**
   * 分组关注 / 探针配置（change 006-group-watch-state · version 2 新增，可选）。
   * key=groupId；全字段无凭据（`probeKeyId` 是 token id 非明文）。v1 切片无此字段——兼容读时省略、merge 回落 `{}`。
   */
  groupWatch?: Record<string, PersistedGroupWatchConfig>;
  /** 密钥关注列表（version 3 新增）。只存 `KeySnapshot.id` 引用，不含明文 key。 */
  watchedKeyIds?: string[];
  /** 全局请求超时 ms（version 4 新增，`WatchConfig.timeoutMs`）。缺失回落默认（60s）。 */
  timeoutMs?: number;
  /**
   * 全局分组探测频率 ms（version 4 · 010 节奏简化，`WatchConfig.probeIntervalMs`）。缺失回落默认（60s）。
   * 注：曾短暂存在的 `refreshIntervalMs`（额度刷新频率）已随「额度刷新固定 30s」退场——旧切片中该键
   * 被 parse 忽略（向后兼容读，不弃整片）。
   */
  probeIntervalMs?: number;
  /** 调度总闸状态（version 4 新增，`WatchConfig.paused`）。缺失回落默认（false=运行）。 */
  paused?: boolean;
  /**
   * 事件日志保留条数（change 011-event-log-system · version 仍 4——同日未发布，随 v4 切片可选兼容读）。
   * 缺失 / 非法回落默认（1000）；合法区间 [100, 10000] 与 stateService.withWatchConfig 同口径。
   */
  logMaxEntries?: number;
  /** 事件日志保留天数（change 011 · version 仍 4）。缺失 / 非法回落默认（7）；合法区间 [1, 90]。 */
  logMaxAgeDays?: number;
}

/** 提取切片时附带的、不在 DeployToolState 内的 UI 偏好（theme/language 是 App 的 React state）。 */
export interface UiPreferences {
  theme: ThemeMode;
  language: Locale;
}

// ---------------------------------------------------------------------------
// 安全断言：落盘前强制「无明文」（最高优先铁律）
// ---------------------------------------------------------------------------

/** 明文哨兵正则——序列化切片里出现即视为泄露（与 credentialStore.redactSecret 同口径的两大模式）。 */
const PLAINTEXT_SENTINEL = /Bearer\s+\S|sk-[A-Za-z0-9]/;

/**
 * 落盘前**强制**断言切片无明文（安全铁律，fail-closed）。违反即抛、调用方据此**绝不落盘**。
 *
 * 两道关卡：
 *  1) `accessTokenRef` 必须为**空串**或带 `secure:` 前缀（= keychain 指针）——**绝非裸 token**。
 *     裸 token（不带 secure: 前缀的非空串）即判泄露。
 *  2) 整个切片序列化后**不得**命中明文哨兵（`Bearer …` / `sk-…`）——纵深防御，捕获任何字段意外携带的明文。
 */
export const assertNoPlaintextSettings = (settings: PersistedSettings): void => {
  const ref = settings.server.accessTokenRef;
  if (ref !== "" && !ref.startsWith(SECURE_PREFIX)) {
    throw new Error(
      "Refusing to persist settings: accessTokenRef must be empty or a secure: reference, never a raw token.",
    );
  }
  if (PLAINTEXT_SENTINEL.test(JSON.stringify(settings))) {
    throw new Error("Refusing to persist settings: serialized slice contains a plaintext secret sentinel.");
  }
};

// ---------------------------------------------------------------------------
// 纯映射：DeployToolState (+UI 偏好) ⇄ PersistedSettings
// ---------------------------------------------------------------------------

/**
 * 从运行期 `DeployToolState` + UI 偏好抽取持久化切片（纯函数）。
 * 只取安全的非密字段 + secretRef 指针；运行态读快照/events/loadState 一律不入切片。
 */
export const extractPersistedSettings = (
  state: DeployToolState,
  ui: UiPreferences,
): PersistedSettings => ({
  version: PERSISTED_SETTINGS_VERSION,
  server: {
    id: state.server.id,
    displayName: state.server.displayName,
    baseUrl: state.server.baseUrl,
    userId: state.server.userId,
    accessTokenRef: state.server.accessTokenRef,
  },
  theme: ui.theme,
  language: ui.language,
  quotaThresholds: {
    redUsd: state.watch.quotaThresholds.redUsd,
    yellowUsd: state.watch.quotaThresholds.yellowUsd,
  },
  clientPaths: {
    claude: state.clients.claude.configPath,
    codex: state.clients.codex.configPath,
  },
  autoStart: state.watch.autoStart,
  // ★密钥关注持久化真源 = `watch.enabledTokenIds`（id 列表：toggleWatch 维护、restore 回灌、
  // applyReadSnapshot 据此映射 keys[].watched）。**绝不从 `state.keys` 投影**（fix 2026-06-12
  // 反丢失回归）：启动序「restore → setUiPreferences(落盘) → loadFromServer」里，落盘发生在真实
  // keys 加载前——此时 keys 仍是 mock/空、与恢复出的真实 id 零匹配，投影会算出 [] 把用户列表
  // 抹掉（本次会话内存正常、再下次重启即丢）。groupWatch 不丢正因它是独立 map 不依赖 keys。
  watchedKeyIds: state.watch.enabledTokenIds,
  // change 006-group-watch-state：分组关注 / 探针配置进切片（全 id/bool/number/string、无凭据）。
  groupWatch: state.groupWatch,
  // version 4（fix 2026-06-12）：全局超时 + 全局探测频率 + 总闸进切片（纯数值/bool、无凭据）。
  timeoutMs: state.watch.timeoutMs,
  probeIntervalMs: state.watch.probeIntervalMs,
  paused: state.watch.paused,
  // change 011：事件日志保留策略进切片（纯数值、无凭据；version 仍 4——同日未发布）。
  logMaxEntries: state.watch.logMaxEntries,
  logMaxAgeDays: state.watch.logMaxAgeDays,
});

/**
 * 把恢复出的持久化切片 merge 进 `DeployToolState` 默认初值（替代 mock 默认中的对应字段；纯函数）。
 *
 * 仅覆盖切片承载的字段（server 非密子集 + 额度阈值 + 客户端路径 + autoStart）；
 * 运行态（keys/balance/spend/events/loadState/...）一律保留 `defaults` 原值（恢复后由真实探活回灌）。
 * `lastVerifiedAt` 不从切片恢复（运行态时间戳）——保留默认，由首次 `loadFromServer` 成功后重置。
 * theme/language **不在** DeployToolState 内——由 `restoreUiPreferences` 单独取出供 App 用。
 */
export const mergePersistedIntoState = (
  defaults: DeployToolState,
  persisted: PersistedSettings,
): DeployToolState => {
  const watchedKeyIds = persisted.watchedKeyIds;
  const watchedKeyIdSet = watchedKeyIds ? new Set(watchedKeyIds) : null;
  const server: ServerProfile = {
    ...defaults.server,
    id: persisted.server.id,
    displayName: persisted.server.displayName,
    baseUrl: persisted.server.baseUrl,
    userId: persisted.server.userId,
    accessTokenRef: persisted.server.accessTokenRef,
  };
  return {
    ...defaults,
    server,
    watch: {
      ...defaults.watch,
      autoStart: persisted.autoStart,
      enabledTokenIds: watchedKeyIds ?? defaults.watch.enabledTokenIds,
      // version 4：全局超时 / 全局探测频率 / 总闸（旧切片缺失 → 回落默认）。
      timeoutMs: persisted.timeoutMs ?? defaults.watch.timeoutMs,
      probeIntervalMs: persisted.probeIntervalMs ?? defaults.watch.probeIntervalMs,
      paused: persisted.paused ?? defaults.watch.paused,
      // change 011：事件日志保留策略（旧切片缺失 → 回落默认 1000/7）。
      logMaxEntries: persisted.logMaxEntries ?? defaults.watch.logMaxEntries,
      logMaxAgeDays: persisted.logMaxAgeDays ?? defaults.watch.logMaxAgeDays,
      quotaThresholds: {
        redUsd: persisted.quotaThresholds.redUsd,
        yellowUsd: persisted.quotaThresholds.yellowUsd,
      },
    },
    keys: watchedKeyIdSet
      ? defaults.keys.map((key) => ({ ...key, watched: watchedKeyIdSet.has(key.id) }))
      : defaults.keys,
    clients: {
      claude: { ...defaults.clients.claude, configPath: persisted.clientPaths.claude },
      codex: { ...defaults.clients.codex, configPath: persisted.clientPaths.codex },
    },
    // change 006-group-watch-state：v1 / 缺失（兼容读未收）→ 回落默认 `{}`；v2 存在 → 用 persisted 值。
    // 010/012 收口：逐项 pick 已知字段——剥除旧切片条目可能携带的 per-group `probeIntervalMs`（频率，010）
    // 与 `probeEnabled`（启停，012），避免遗留键随每次落盘永久跟车。
    groupWatch: persisted.groupWatch
      ? Object.fromEntries(
          Object.entries(persisted.groupWatch).map(([groupId, entry]) => [
            groupId,
            {
              groupId: entry.groupId,
              watched: entry.watched,
              ...(entry.probeKeyId !== undefined ? { probeKeyId: entry.probeKeyId } : {}),
              ...(entry.probeModel !== undefined ? { probeModel: entry.probeModel } : {}),
            },
          ]),
        )
      : defaults.groupWatch,
  };
};

/** 从恢复出的切片取 UI 偏好（theme/language）供 App 初始化（DeployToolState 不含这两者）。 */
export const restoreUiPreferences = (persisted: PersistedSettings): UiPreferences => ({
  theme: persisted.theme,
  language: persisted.language,
});

// ---------------------------------------------------------------------------
// 切片校验（首启/版本不符/损坏 → null 走默认，不抛）
// ---------------------------------------------------------------------------

const isClientPaths = (value: unknown): value is PersistedClientPaths =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Record<string, unknown>).claude === "string" &&
  typeof (value as Record<string, unknown>).codex === "string";

const isServerProfile = (value: unknown): value is PersistedServerProfile => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.displayName === "string" &&
    typeof v.baseUrl === "string" &&
    typeof v.userId === "string" &&
    typeof v.accessTokenRef === "string"
  );
};

const isThresholds = (value: unknown): value is PersistedQuotaThresholds => {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.redUsd === "number" && typeof v.yellowUsd === "number";
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * 校验恢复出的 `groupWatch` 是否为合法 `Record<groupId, PersistedGroupWatchConfig>`（change 006 · TODO-P2）。
 * 逐项校验必填 `groupId:string` / `watched:bool` + 可选 `probeKeyId?:string` / `probeModel?:string`；
 * 旧字段 `probeEnabled?:bool`（012 退场）/ `probeIntervalMs?:number`（010 退场）**容忍存在**
 * （合法即过、merge 时剥除——新旧落盘形态都能恢复，绝不因退场字段弃数据）。**与公共字段解耦**——
 * 本守卫不过时仅省略 `groupWatch`（回落 `{}`），**绝不**致 `parsePersistedSettings` 弃整片（AC-Persist-5）。
 */
const isGroupWatchRecord = (
  value: unknown,
): value is Record<string, PersistedGroupWatchConfig> => {
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value as Record<string, unknown>).every((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const w = entry as Record<string, unknown>;
    return (
      typeof w.groupId === "string" &&
      typeof w.watched === "boolean" &&
      (w.probeEnabled === undefined || typeof w.probeEnabled === "boolean") &&
      (w.probeKeyId === undefined || typeof w.probeKeyId === "string") &&
      (w.probeModel === undefined || typeof w.probeModel === "string") &&
      (w.probeIntervalMs === undefined || typeof w.probeIntervalMs === "number")
    );
  });
};

/**
 * 校验从 store 读回的原始值并**向后兼容读**回灌（change 006-group-watch-state · TODO-P2，修数据丢失级回归）。
 *
 * version 守护（**向后兼容读**，替代旧「版本不符即整片弃用」数据丢失 bug）：
 *  ① `version` 必须是数值且在 `[1, PERSISTED_SETTINGS_VERSION]`（**未来版本** / 非数值 / 损坏才弃整片）；
 *  ② **公共字段**（server / theme / language / quotaThresholds / clientPaths / autoStart，v1/v2 同形）照常逐字段
 *     校验回灌——任一不过仍 return null（公共字段是切片骨架，骨架坏才弃；与 groupWatch 可选解耦）；
 *  ③ `groupWatch` 按版本**可选兼容读**：`v.version >= 2 && isGroupWatchRecord(v.groupWatch)` → 收，否则
 *     省略留 undefined（v1 / 缺失 / 坏，merge 时回落 `defaults.groupWatch={}`）；
 *  ④ **绝不因 `groupWatch` 缺失 / 坏 → return null 弃整片**——v1 用户升级后 `groupWatch` 为空但**连接配置完整保留**；
 *  ⑤ 返回切片 `version` **归一到 `PERSISTED_SETTINGS_VERSION`**。
 *
 * 首启（null/undefined）→ null（调用方走默认 + 记日志）。
 */
export const parsePersistedSettings = (raw: unknown): PersistedSettings | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  // ① version 范围校验：未来版本 / 非数值 / 损坏才弃整片（不再「不符即弃」——修数据丢失级回归）。
  if (typeof v.version !== "number" || v.version < 1 || v.version > PERSISTED_SETTINGS_VERSION) {
    return null;
  }
  // ② 公共字段逐字段校验（切片骨架；任一不过才弃整片，与 groupWatch 可选解耦）。
  if (!isServerProfile(v.server)) return null;
  if (v.theme !== "dark" && v.theme !== "light") return null;
  if (v.language !== "en" && v.language !== "zh") return null;
  if (!isThresholds(v.quotaThresholds)) return null;
  if (!isClientPaths(v.clientPaths)) return null;
  if (typeof v.autoStart !== "boolean") return null;
  // ③ groupWatch 可选兼容读（v1/缺失/坏 → undefined、不弃整片，AC-Persist-1/-5）。
  const groupWatch = v.version >= 2 && isGroupWatchRecord(v.groupWatch) ? v.groupWatch : undefined;
  const watchedKeyIds = v.version >= 3 && isStringArray(v.watchedKeyIds) ? v.watchedKeyIds : undefined;
  // version 4：全局超时 / 全局探测频率 / 总闸（缺失 / 非法 → 各自省略，merge 回落默认；下限与 withWatchConfig
  // 同口径）。旧切片可能携带的 `refreshIntervalMs`（已退场）在此被忽略——不收、不弃整片。
  const timeoutMs =
    v.version >= 4 && typeof v.timeoutMs === "number" && Number.isInteger(v.timeoutMs) && v.timeoutMs >= 1_000
      ? v.timeoutMs
      : undefined;
  const probeIntervalMs =
    v.version >= 4 &&
    typeof v.probeIntervalMs === "number" &&
    Number.isInteger(v.probeIntervalMs) &&
    v.probeIntervalMs >= 15_000
      ? v.probeIntervalMs
      : undefined;
  const paused = v.version >= 4 && typeof v.paused === "boolean" ? v.paused : undefined;
  // change 011：事件日志保留策略（version 仍 4 可选兼容读；非法回落默认——区间与 withWatchConfig 同口径）。
  const logMaxEntries =
    v.version >= 4 &&
    typeof v.logMaxEntries === "number" &&
    Number.isInteger(v.logMaxEntries) &&
    v.logMaxEntries >= 100 &&
    v.logMaxEntries <= 10_000
      ? v.logMaxEntries
      : undefined;
  const logMaxAgeDays =
    v.version >= 4 &&
    typeof v.logMaxAgeDays === "number" &&
    Number.isInteger(v.logMaxAgeDays) &&
    v.logMaxAgeDays >= 1 &&
    v.logMaxAgeDays <= 90
      ? v.logMaxAgeDays
      : undefined;
  return {
    // ⑤ version 归一到当前。
    version: PERSISTED_SETTINGS_VERSION,
    server: v.server,
    theme: v.theme,
    language: v.language,
    quotaThresholds: v.quotaThresholds,
    clientPaths: v.clientPaths,
    autoStart: v.autoStart,
    // 仅在收到合法 groupWatch 时附带（v1 / 缺失 / 坏 → 省略，merge 回落 `{}`）。
    ...(groupWatch ? { groupWatch } : {}),
    ...(watchedKeyIds ? { watchedKeyIds } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(probeIntervalMs !== undefined ? { probeIntervalMs } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...(logMaxEntries !== undefined ? { logMaxEntries } : {}),
    ...(logMaxAgeDays !== undefined ? { logMaxAgeDays } : {}),
  };
};

// ---------------------------------------------------------------------------
// 可注入持久化端口：load / save（生产=Tauri store；测试=内存；非 Tauri=no-op）
// ---------------------------------------------------------------------------

/**
 * 持久化端口契约。`load` 取回**原始**落盘值（`unknown`；null/undefined=首启/缺失）；
 * `save` 落盘（**调用方已 assert 无明文**）。
 *
 * 设计（R7：单一校验点）：端口只管 IO，**不做**版本/结构校验，也不做明文断言——
 *  - 版本/结构校验在 `restoreSettings` 经 `parsePersistedSettings` 统一进行（首启/版本不符/损坏 → 默认）；
 *  - 明文断言在 `persistSettings` 编排里统一前置（fail-closed）。
 * 这样真实 Tauri 适配器与内存替身**走同一校验路径**，行为一致、可单测版本迁移。
 */
export interface SettingsStorePort {
  load(): Promise<unknown>;
  save(settings: PersistedSettings): Promise<void>;
}

/**
 * 生产端口：经 Tauri store 插件落盘到 `app_data_dir/settings.json`。
 * 懒加载并缓存 `Store` 句柄（首次 load() 时打开）。`save()` 写 key 后显式 `store.save()` 落盘。
 * 静态 import 的 `storeLoad` 仅在此处**调用**——浏览器/测试不会走到这（由 `createSettingsStore` 守卫）。
 */
export const createTauriSettingsStore = (): SettingsStorePort => {
  let storePromise: Promise<Store> | undefined;
  const getStore = (): Promise<Store> => {
    if (!storePromise) {
      // defaults:{} 必填（StoreOptions）；autoSave:false——我们在 save() 里显式 store.save() 落盘。
      storePromise = storeLoad(SETTINGS_STORE_PATH, { defaults: {}, autoSave: false });
    }
    return storePromise;
  };

  return {
    async load() {
      // 返回**原始**落盘值（不校验）——版本/结构校验在 restoreSettings 统一进行。
      const store = await getStore();
      return store.get<unknown>(SETTINGS_STORE_KEY);
    },
    async save(settings) {
      const store = await getStore();
      await store.set(SETTINGS_STORE_KEY, settings);
      await store.save();
    },
  };
};

/**
 * 内存端口（测试 / 非 Tauri 兜底）。不触真实 store 插件、不触真实 invoke、不落任何磁盘。
 * `seed` 注入初始切片以测「启动恢复」；`saved` 暴露最后落盘值以做「无明文」断言。
 */
export interface InMemorySettingsStore extends SettingsStorePort {
  /** 最后一次 `save()` 落盘的切片（测试据此断言切片正确 + 无明文）；从未保存为 null。 */
  saved: PersistedSettings | null;
}

export const createInMemorySettingsStore = (
  seed: PersistedSettings | null = null,
): InMemorySettingsStore => {
  let current: PersistedSettings | null = seed;
  return {
    saved: seed,
    async load() {
      return current;
    },
    async save(settings) {
      current = settings;
      (this as InMemorySettingsStore).saved = settings;
    },
  };
};

export const createBrowserSettingsStore = (): SettingsStorePort => ({
  async load() {
    if (typeof window === "undefined") return null;
    try {
      const raw = window.localStorage.getItem(SETTINGS_BROWSER_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as unknown) : null;
    } catch (error) {
      console.warn("Failed to load browser settings; falling back to defaults.", error);
      return null;
    }
  },
  async save(settings) {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(SETTINGS_BROWSER_STORAGE_KEY, JSON.stringify(settings));
  },
});

/**
 * 解析当前运行时应使用的端口：
 *  - Tauri 运行时 → `createTauriSettingsStore`（真实落盘）；
 *  - 否则（浏览器 dev / 测试无注入）→ 内存端口（no-op 落盘、不崩浏览器 dev）。
 * 生产代码（App）不必判 runtime——调本函数即得正确端口；测试直接注入内存端口绕过。
 */
export const createSettingsStore = (): SettingsStorePort =>
  isTauriRuntime()
    ? createTauriSettingsStore()
    : typeof window !== "undefined" && window.localStorage
      ? createBrowserSettingsStore()
      : createInMemorySettingsStore();

// ---------------------------------------------------------------------------
// 编排：落盘（前置 assert 无明文）/ 恢复初值
// ---------------------------------------------------------------------------

/**
 * 落盘编排：抽切片 → **强制 assert 无明文** → 经端口 save。assert 失败即抛、**绝不落盘**（fail-closed）。
 * 供 stateService 在每次设置变更后 fire-and-forget 调用（失败记日志、不阻断 UI）。
 */
export const persistSettings = async (
  store: SettingsStorePort,
  state: DeployToolState,
  ui: UiPreferences,
): Promise<void> => {
  const slice = extractPersistedSettings(state, ui);
  assertNoPlaintextSettings(slice); // 安全铁律：泄露即抛，下一行不执行。
  await store.save(slice);
};

/**
 * 启动恢复编排：从端口读切片 → 校验 → merge 进默认初值 + 取 UI 偏好。
 * 缺失/首启/版本不符/损坏 → 返回默认 state + 默认 UI 偏好（theme=fallback / language=defaultLocale），并标 `restored:false`。
 * 恢复后 `state.server.accessTokenRef` 指向 keychain 条目，resolve 照常（本片不碰 keychain）。
 */
export interface RestoreResult {
  state: DeployToolState;
  ui: UiPreferences;
  /** true=成功从持久化切片恢复；false=首启/版本不符/损坏走默认。 */
  restored: boolean;
}

export const restoreSettings = async (
  store: SettingsStorePort,
  defaults: DeployToolState,
  fallbackUi: UiPreferences = { theme: "dark", language: defaultLocale },
): Promise<RestoreResult> => {
  let raw: unknown = null;
  try {
    raw = await store.load();
  } catch (error) {
    // 读失败（store 不可用/损坏）→ 走默认，不崩启动。
    console.warn("Failed to load persisted settings; falling back to defaults.", error);
  }
  // 单一校验点：首启/版本不符/结构损坏 → null → 走默认（记日志）。
  const persisted = parsePersistedSettings(raw);
  if (!persisted) {
    if (raw != null) {
      // 有落盘值但校验未过（版本不符/损坏）——记日志后走默认。
      console.warn("Persisted settings are missing, outdated, or invalid; falling back to defaults.");
    }
    return { state: defaults, ui: fallbackUi, restored: false };
  }
  return {
    state: mergePersistedIntoState(defaults, persisted),
    ui: restoreUiPreferences(persisted),
    restored: true,
  };
};
