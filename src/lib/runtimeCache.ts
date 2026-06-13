/**
 * 运行态检测缓存持久化层（change 007-persist-check-results · TODO-S1，spec §3.3 新增第 15 条 / §3.4 新增断言）。
 *
 * 根因：探测结果（`probeResults`）、per-key 两维健康（`TokenHealth`）、倍率采样历史（`ratioHistory`）
 * 此前钉为「运行态、不持久化」（spec §3.3 第 14 条旧口径）——重启后 UI 一片「未探测」、倍率涨跌趋势清零；
 * 本片把三块收口为跨重启持久化（独立 `runtime-cache.json`），恢复后带原 `checkedAt`/`capturedAt` 真值、不冒充新鲜。
 *
 * 设计取向（镜像 settingsStore.ts 成熟范式，但**完全独立、零耦合**——change §3.A.1/§3.A.2 P1-1 钉死）：
 *  - **独立文件**：`app_data_dir/runtime-cache.json`，与 `settings.json` 同目录但物理分文件；
 *  - **独立版本号**：`RUNTIME_CACHE_VERSION`（从 1 起），不复用、不耦合 `PERSISTED_SETTINGS_VERSION`；
 *  - **独立断言**：`assertNoPlaintextRuntimeCache`，与 `assertNoPlaintextSettings` 解耦——缓存内容（人读 message）
 *    万一命中哨兵只丢弃缓存该次落盘，**绝不**波及用户设置持久化（两文件、两队列、两断言完全解耦）；
 *  - **可注入端口**（`RuntimeCachePort`）：生产 Tauri store / 测试内存 / 非 Tauri no-op（内存端口天然 no-op）；
 *  - **静态 import** `@tauri-apps/plugin-store`（缺包在 `tsc && vite build` 期即暴露，沿 settingsStore 既有约定）。
 *
 * **安全铁律**：缓存内容零明文 by design（id 引用 / 归因 / 双维分类 / checkedAt / 已脱敏 message）；
 * 落盘前 `assertNoPlaintextRuntimeCache` 强制断言（fail-closed），违反即抛、调用方据此丢弃本次落盘。
 */

import { load as storeLoad, type Store } from "@tauri-apps/plugin-store";
import type {
  DeployToolState,
  GroupConnectivityStatus,
  GroupRequestHealthResult,
  KeyHealthResult,
  KeyValidityStatus,
  ProbeAttribution,
  ProbeDim1Result,
  ProbeDim2Result,
  ProbeResult,
  RatioSample,
  TokenHealth,
} from "./models";
import { isTauriRuntime } from "./runtime";

// ---------------------------------------------------------------------------
// 缓存切片形状（DeployToolState 的运行态检测子集；与 PersistedSettings 完全解耦）
// ---------------------------------------------------------------------------

/**
 * 当前缓存切片版本（change 007 · 从 1 起，**独立于** `PERSISTED_SETTINGS_VERSION`——
 * 两者不复用、不耦合，settings 切片本片零接触，change-review P1-1）。
 * 首启 / 未来版本 / 损坏 → 空默认（记日志）；版本范围内经 `parsePersistedRuntimeCache`
 * **向后兼容读**（§3.3 第 14 条同款纪律：范围校验 + 子树逐项校验，单子树坏只弃该子树）。
 */
export const RUNTIME_CACHE_VERSION = 1;

/** 缓存文件名（落 Tauri `app_data_dir`，与 `settings.json` 同目录但**物理分文件**）。 */
export const RUNTIME_CACHE_PATH = "runtime-cache.json";

/** store 内承载整个缓存切片的单一 key（镜像 SETTINGS_STORE_KEY 范式）。 */
export const RUNTIME_CACHE_KEY = "runtimeCache";

/**
 * 运行态检测缓存切片（change 007 · §3.A.1）。三块业务子树：
 *  - `probeResults`：每组最后一次双维探测结果（整映射照存；零明文 by design——id 引用/归因/
 *    双维分类/checkedAt/已脱敏 message）；
 *  - `keyHealth`：per-key 两维最后结果（**仅 live 态提取、仅非全-unknown 条目**——mock 占位健康绝不入缓存）；
 *  - `ratioHistory`：每组最近 N 点倍率采样（沿用 app-state `RATIO_HISTORY_LIMIT=50`，照存）。
 * `ratioEvents` / 人读 `events` / balance / spend / loadState 等运行态字段**不入缓存**（AC-8）。
 */
export interface PersistedRuntimeCache {
  version: number;
  /** 本次落盘时刻（ISO，注入 now() 产出）。元数据，恢复时不参与业务真值。 */
  savedAt: string;
  /** 每组最后一次双维探测结果（key=groupId；MVP 单 provider，键语义 `(provider, groupId)` 预留）。 */
  probeResults: Record<string, ProbeResult>;
  /** per-key 两维健康（key=tokenId；仅 live 态、仅非全-unknown 条目）。 */
  keyHealth: Record<string, TokenHealth>;
  /** 每组倍率采样历史（key=groupId；每组 ≤ 50 点）。恢复后末项天然成为重启后首次涨跌检测基准。 */
  ratioHistory: Record<string, RatioSample[]>;
}

/** 空默认缓存（缺失/损坏/未来版本/load 抛错时的恢复产物——不崩、不伪造）。 */
export const emptyRuntimeCache = (): PersistedRuntimeCache => ({
  version: RUNTIME_CACHE_VERSION,
  savedAt: "",
  probeResults: {},
  keyHealth: {},
  ratioHistory: {},
});

// ---------------------------------------------------------------------------
// 安全断言：落盘前强制「无明文」（fail-closed；与 assertNoPlaintextSettings 完全解耦）
// ---------------------------------------------------------------------------

/**
 * 明文哨兵正则——与 settings 同口径（`Bearer …` / `sk-…` 两大模式，change §3.A.1 哨兵口径）。
 * 经 groupMonitor 真实 `probeMessage` 形态夹具验证零误杀（runtimeCache.test.ts）：四种归因 message
 * 均为纯中文摘要 + errorKind 枚举 / HTTP 状态 / 延迟数字，**无 `sk-`/`Bearer` 片段**——
 * 故无需收窄为完整 key 体模式（change §8 风险 1 预案未触发）。
 */
const RUNTIME_PLAINTEXT_SENTINEL = /Bearer\s+\S|sk-[A-Za-z0-9]/;

/**
 * 落盘前**强制**断言缓存无明文（fail-closed）。违反即抛、调用方据此**丢弃本次缓存落盘**。
 * 与 `assertNoPlaintextSettings` 解耦——本断言失败只影响缓存路径，**绝不**波及 settings 持久化
 * （两文件、两队列、两断言完全分离，杜绝检测文本误伤用户设置落盘这一耦合故障面，change §3.A.1）。
 */
export const assertNoPlaintextRuntimeCache = (cache: PersistedRuntimeCache): void => {
  if (RUNTIME_PLAINTEXT_SENTINEL.test(JSON.stringify(cache))) {
    throw new Error(
      "Refusing to persist runtime cache: serialized cache contains a plaintext secret sentinel.",
    );
  }
};

// ---------------------------------------------------------------------------
// 纯映射：DeployToolState → PersistedRuntimeCache（提取闸）
// ---------------------------------------------------------------------------

/**
 * 从运行期 `DeployToolState` 提取缓存切片（纯函数，change 007 · TODO-S1）。
 *
 * 提取闸（§3.A.1）：
 *  - `probeResults` / `ratioHistory` **整映射照存**（探测结果是真实 intent 产物、倍率史来自真实读快照捕获，
 *    与读快照 dataSource 无关，零伪造风险）；
 *  - `keyHealth` 仅在 `state.dataSource === "live"` 时提取（mock 态提取为空，AC-9——mock 占位健康
 *    绝不入缓存），且仅收**至少一维非 unknown** 的条目（全-unknown 占位不值得占缓存、恢复亦无意义）。
 */
export const extractRuntimeCache = (state: DeployToolState, now: Date): PersistedRuntimeCache => {
  const keyHealth: Record<string, TokenHealth> = {};
  if (state.dataSource === "live") {
    for (const key of state.keys) {
      const health = key.health;
      // 至少一维非 unknown 才入缓存（两维全 unknown = 未探测占位，不持久化、不伪造）。
      if (health.keyValidity.status !== "unknown" || health.groupRequest.status !== "unknown") {
        keyHealth[key.id] = health;
      }
    }
  }
  return {
    version: RUNTIME_CACHE_VERSION,
    savedAt: now.toISOString(),
    probeResults: state.probeResults,
    keyHealth,
    ratioHistory: state.ratioHistory,
  };
};

// ---------------------------------------------------------------------------
// 切片校验（向后兼容读：范围校验 + 三子树逐项校验，单子树坏只弃该子树、绝不弃整片）
// ---------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === "string";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isOptionalString = (value: unknown): boolean => value === undefined || isString(value);

const isOptionalNumber = (value: unknown): boolean => value === undefined || isFiniteNumber(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const PROBE_ATTRIBUTIONS: readonly ProbeAttribution[] = [
  "healthy",
  "probe-key-invalid",
  "probe-failed",
  "group-route-down",
  "unprobeable",
];

const KEY_VALIDITY_STATUSES: readonly KeyValidityStatus[] = [
  "unknown",
  "valid",
  "disabled",
  "expired",
  "quota_exceeded",
];

const GROUP_CONNECTIVITY_STATUSES: readonly GroupConnectivityStatus[] = [
  "unknown",
  "ok",
  "timeout",
  "blocked",
  "model_unavailable",
];

const isDim1 = (value: unknown): value is ProbeDim1Result => {
  if (!isRecord(value)) return false;
  return (
    typeof value.valid === "boolean" &&
    Array.isArray(value.availableModels) &&
    value.availableModels.every(isString) &&
    isFiniteNumber(value.latencyMs) &&
    isOptionalNumber(value.status) &&
    isOptionalString(value.errorKind)
  );
};

const isDim2 = (value: unknown): value is ProbeDim2Result => {
  if (!isRecord(value)) return false;
  return (
    typeof value.connected === "boolean" &&
    isString(value.model) &&
    isFiniteNumber(value.latencyMs) &&
    isOptionalNumber(value.status) &&
    isOptionalString(value.errorKind)
  );
};

const isProbeResult = (value: unknown): value is ProbeResult => {
  if (!isRecord(value)) return false;
  return (
    isString(value.groupId) &&
    isString(value.probeKeyId) &&
    PROBE_ATTRIBUTIONS.includes(value.attribution as ProbeAttribution) &&
    isDim1(value.dim1) &&
    (value.dim2 === null || isDim2(value.dim2)) &&
    isString(value.checkedAt) &&
    isFiniteNumber(value.latencyMs) &&
    isString(value.message)
  );
};

const isKeyHealthResult = (value: unknown): value is KeyHealthResult => {
  if (!isRecord(value)) return false;
  return (
    value.dimension === "key-validity" &&
    isString(value.tokenId) &&
    KEY_VALIDITY_STATUSES.includes(value.status as KeyValidityStatus) &&
    isOptionalString(value.checkedAt) &&
    isOptionalNumber(value.latencyMs) &&
    isString(value.message)
  );
};

const isGroupRequestHealthResult = (value: unknown): value is GroupRequestHealthResult => {
  if (!isRecord(value)) return false;
  return (
    value.dimension === "group-real-request" &&
    isString(value.tokenId) &&
    isString(value.groupId) &&
    GROUP_CONNECTIVITY_STATUSES.includes(value.status as GroupConnectivityStatus) &&
    isOptionalString(value.checkedAt) &&
    isOptionalNumber(value.latencyMs) &&
    isString(value.model) &&
    isString(value.message)
  );
};

const isTokenHealth = (value: unknown): value is TokenHealth =>
  isRecord(value) && isKeyHealthResult(value.keyValidity) && isGroupRequestHealthResult(value.groupRequest);

const isRatioValue = (value: unknown): boolean =>
  isFiniteNumber(value) || value === "auto" || value === "unknown";

const isRatioSample = (value: unknown): value is RatioSample => {
  if (!isRecord(value)) return false;
  const perModelOk =
    value.perModel === undefined ||
    (isRecord(value.perModel) && Object.values(value.perModel).every(isFiniteNumber));
  return isString(value.groupId) && isRatioValue(value.ratio) && isString(value.capturedAt) && perModelOk;
};

/** 子树校验（逐项 every——任一条目坏即判该子树坏，沿 settingsStore.isGroupWatchRecord 既有范式）。 */
const isProbeResultRecord = (value: unknown): value is Record<string, ProbeResult> =>
  isRecord(value) && Object.values(value).every(isProbeResult);

const isKeyHealthRecord = (value: unknown): value is Record<string, TokenHealth> =>
  isRecord(value) && Object.values(value).every(isTokenHealth);

const isRatioHistoryRecord = (value: unknown): value is Record<string, RatioSample[]> =>
  isRecord(value) &&
  Object.values(value).every((entry) => Array.isArray(entry) && entry.every(isRatioSample));

/**
 * 校验从 store 读回的原始值并**向后兼容读**（change 007 · TODO-S1，§3.3 第 14 条同款纪律）：
 *  ① `version` 必须是数值且在 `[1, RUNTIME_CACHE_VERSION]`——非对象 / 非数值 / 未来版本才返 null（弃整片）；
 *  ② **三子树逐项结构校验**：`probeResults` / `keyHealth` / `ratioHistory` 各自独立校验，
 *     单子树损坏 / 缺失**只弃该子树**（回落 `{}`）、**绝不**弃整片——三块业务子树互不连坐；
 *  ③ `savedAt` 是元数据：非串容忍回落 `""`（不因元数据损坏弃业务数据）；
 *  ④ 返回切片 `version` 归一到 `RUNTIME_CACHE_VERSION`。
 *
 * 首启（null/undefined）/ 整片损坏 → null（调用方走空默认 + 记日志，不崩、不伪造）。
 */
export const parsePersistedRuntimeCache = (raw: unknown): PersistedRuntimeCache | null => {
  if (!isRecord(raw)) return null;
  // ① version 范围校验：未来版本 / 非数值 → 弃整片（未来形状未知，不可半读）。
  if (typeof raw.version !== "number" || raw.version < 1 || raw.version > RUNTIME_CACHE_VERSION) {
    return null;
  }
  // ② 三子树独立校验：单子树坏只弃该子树（回落 {}），其余照常恢复。
  const probeResults = isProbeResultRecord(raw.probeResults) ? raw.probeResults : {};
  const keyHealth = isKeyHealthRecord(raw.keyHealth) ? raw.keyHealth : {};
  const ratioHistory = isRatioHistoryRecord(raw.ratioHistory) ? raw.ratioHistory : {};
  return {
    // ④ version 归一到当前。
    version: RUNTIME_CACHE_VERSION,
    // ③ savedAt 元数据容忍：非串回落空串，不连坐业务子树。
    savedAt: isString(raw.savedAt) ? raw.savedAt : "",
    probeResults,
    keyHealth,
    ratioHistory,
  };
};

// ---------------------------------------------------------------------------
// 可注入持久化端口：load / save（生产=Tauri store；测试=内存；非 Tauri=no-op）
// ---------------------------------------------------------------------------

/**
 * 缓存持久化端口契约（镜像 `SettingsStorePort` 范式、独立类型不复用）。
 * `load` 取回**原始**落盘值（`unknown`；null/undefined=首启/缺失）；`save` 落盘（调用方已 assert 无明文）。
 * 端口只管 IO——版本/结构校验在 `restoreRuntimeCache` 经 `parsePersistedRuntimeCache` 统一进行，
 * 明文断言在 `persistRuntimeCache` 编排里统一前置（fail-closed）；真实适配器与内存替身走同一校验路径。
 */
export interface RuntimeCachePort {
  load(): Promise<unknown>;
  save(cache: PersistedRuntimeCache): Promise<void>;
}

/**
 * 生产端口：经 Tauri store 插件落盘到 `app_data_dir/runtime-cache.json`。
 * 懒加载并缓存 `Store` 句柄（首次 load()/save() 时打开）；`save()` 写 key 后显式 `store.save()` 落盘。
 */
export const createTauriRuntimeCacheStore = (): RuntimeCachePort => {
  let storePromise: Promise<Store> | undefined;
  const getStore = (): Promise<Store> => {
    if (!storePromise) {
      // defaults:{} 必填（StoreOptions）；autoSave:false——save() 里显式 store.save() 落盘（沿 settings 范式）。
      storePromise = storeLoad(RUNTIME_CACHE_PATH, { defaults: {}, autoSave: false });
    }
    return storePromise;
  };

  return {
    async load() {
      const store = await getStore();
      return store.get<unknown>(RUNTIME_CACHE_KEY);
    },
    async save(cache) {
      const store = await getStore();
      await store.set(RUNTIME_CACHE_KEY, cache);
      await store.save();
    },
  };
};

/**
 * 内存端口（测试 / 非 Tauri 兜底 no-op）。不触真实 store 插件、不落任何磁盘。
 * `seed` 注入初始**原始值**（`unknown`——可注入损坏样例测容错）；
 * `saved` 暴露最后一次 `save()` 落盘的切片（测试据此断言内容正确 + 无明文）；从未保存为 null。
 */
export interface InMemoryRuntimeCacheStore extends RuntimeCachePort {
  saved: PersistedRuntimeCache | null;
}

export const createInMemoryRuntimeCacheStore = (seed: unknown = null): InMemoryRuntimeCacheStore => {
  let current: unknown = seed;
  const store: InMemoryRuntimeCacheStore = {
    saved: null,
    async load() {
      return current;
    },
    async save(cache) {
      current = cache;
      store.saved = cache;
    },
  };
  return store;
};

/**
 * 解析当前运行时应使用的端口：Tauri 运行时 → 真实落盘；否则（浏览器 dev / 测试无注入）→
 * 内存端口（天然 no-op 落盘，change §3.A.1「非 Tauri no-op」口径——运行态缓存丢失无害，重启即重测）。
 */
export const createRuntimeCacheStore = (): RuntimeCachePort =>
  isTauriRuntime() ? createTauriRuntimeCacheStore() : createInMemoryRuntimeCacheStore();

// ---------------------------------------------------------------------------
// 编排：落盘（前置 assert 无明文）/ 启动恢复（缺失/损坏/未来版本/抛错 → 空默认）
// ---------------------------------------------------------------------------

/**
 * 落盘编排：提取切片（live 闸 + 非全-unknown 过滤）→ **强制 assert 无明文** → 经端口 save。
 * assert 失败即抛、**该次绝不落盘**（fail-closed）；调用方（stateService 独立缓存队列）catch 记日志，
 * 绝不抛给意图调用方、绝不波及 settings 持久化路径。
 */
export const persistRuntimeCache = async (
  port: RuntimeCachePort,
  state: DeployToolState,
  now: Date,
): Promise<void> => {
  const cache = extractRuntimeCache(state, now);
  assertNoPlaintextRuntimeCache(cache); // 安全铁律：哨兵命中即抛，下一行不执行。
  await port.save(cache);
};

/**
 * 启动恢复编排：从端口读原始值 → `parsePersistedRuntimeCache` 校验（向后兼容读）。
 * 文件缺失 / 损坏 / 未来版本 / load 抛错 → **空默认 + 记日志**（不崩、不伪造、不影响 settings 恢复——
 * 调用方 `restoreFromStore` 在 settings 恢复后调用本函数，两路径完全独立）。
 */
export const restoreRuntimeCache = async (port: RuntimeCachePort): Promise<PersistedRuntimeCache> => {
  let raw: unknown = null;
  try {
    raw = await port.load();
  } catch (error) {
    // 读失败（store 不可用/IO 错）→ 空默认，不崩启动、不影响 settings。
    console.warn("Failed to load the runtime check cache; starting with an empty cache.", error);
    return emptyRuntimeCache();
  }
  if (raw == null) {
    // 首启 / 文件缺失：正常路径，空默认（info 级，不当损坏告警）。
    console.info("Runtime check cache is absent; starting with an empty cache.");
    return emptyRuntimeCache();
  }
  const parsed = parsePersistedRuntimeCache(raw);
  if (!parsed) {
    // 整片损坏 / 未来版本：空默认 + 记日志（不伪造、不回写）。
    console.warn("Runtime check cache is invalid or from a future version; starting with an empty cache.");
    return emptyRuntimeCache();
  }
  return parsed;
};
