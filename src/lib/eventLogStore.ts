/**
 * 事件日志持久化层（app-state change 011-event-log-system · TODO-S3）。
 *
 * 根因：events 此前仅运行态、封顶 50、不持久化——重启即丢，谈不上「存 7 天」；且日志有独立生命周期
 * （清空 / 保留裁剪），不应与 settings / runtime-cache 共文件共队列。本片把结构化事件日志收口为
 * 独立 `event-log.json` 持久化（三文件三队列三断言互不连坐；runtime-cache AC-8「events 不入缓存」契约不动）。
 *
 * 设计取向（**镜像 runtimeCache.ts 成熟范式，但完全独立、零耦合**）：
 *  - **独立文件**：`app_data_dir/event-log.json`，与 settings.json / runtime-cache.json 同目录但物理分文件；
 *  - **独立版本号**：`EVENT_LOG_VERSION`（从 1 起），不复用、不耦合其它切片版本；
 *  - **独立断言**：`assertNoPlaintextEventLog`，fail-closed——日志内容万一命中明文哨兵只丢弃该次落盘，
 *    绝不波及 settings / runtime-cache 持久化路径；
 *  - **可注入端口**（`EventLogStorePort`）：生产 Tauri store / 测试内存 / 非 Tauri no-op（内存端口天然 no-op）；
 *  - **静态 import** `@tauri-apps/plugin-store`（缺包在 `tsc && vite build` 期即暴露，沿既有约定）。
 *
 * **安全铁律**：日志内容零明文 by design（messageKey 是 i18n 键、params 是组 id / key 名 / 状态枚举等
 * 机器语义原值）；落盘前 `assertNoPlaintextEventLog` 强制断言（fail-closed），违反即抛、调用方据此丢弃本次落盘。
 */

import { load as storeLoad, type Store } from "@tauri-apps/plugin-store";
import type { EventLogEntry } from "./models";
import { isTauriRuntime } from "./runtime";

// ---------------------------------------------------------------------------
// 持久化切片形状（events 流照存；与 PersistedSettings / PersistedRuntimeCache 完全解耦）
// ---------------------------------------------------------------------------

/**
 * 当前事件日志切片版本（change 011 · 从 1 起，独立于 settings / runtime-cache 版本号）。
 * 首启 / 未来版本 / 损坏 → 空默认（记日志）；版本范围内经 `parsePersistedEventLog` 向后兼容读。
 */
export const EVENT_LOG_VERSION = 1;

/** 日志文件名（落 Tauri `app_data_dir`，与 settings.json / runtime-cache.json 物理分文件）。 */
export const EVENT_LOG_PATH = "event-log.json";

/** store 内承载整个日志切片的单一 key（镜像 SETTINGS_STORE_KEY / RUNTIME_CACHE_KEY 范式）。 */
export const EVENT_LOG_KEY = "eventLog";

/**
 * 事件日志持久化切片（change 011 · §3.A.1）。`events` 为结构化条目流（最新在前，与运行态同序），
 * 保留裁剪由调用方（stateService `applyLogRetention`）在 push 与 restore 双处施加——本层只管 IO 形状。
 */
export interface PersistedEventLog {
  version: number;
  /** 本次落盘时刻（ISO，注入 now() 产出）。元数据，恢复时不参与业务真值。 */
  savedAt: string;
  /** 结构化事件条目（messageKey + params，零渲染串、零明文）。 */
  events: EventLogEntry[];
}

/** 空默认日志切片（缺失/损坏/未来版本/load 抛错时的恢复产物——不崩、不伪造）。 */
export const emptyEventLog = (): PersistedEventLog => ({
  version: EVENT_LOG_VERSION,
  savedAt: "",
  events: [],
});

// ---------------------------------------------------------------------------
// 安全断言：落盘前强制「无明文」（fail-closed；与 settings / runtime-cache 断言完全解耦）
// ---------------------------------------------------------------------------

/** 明文哨兵正则——与 settings / runtime-cache 同口径（`Bearer …` / `sk-…` 两大模式）。 */
const EVENT_LOG_PLAINTEXT_SENTINEL = /Bearer\s+\S|sk-[A-Za-z0-9]/;

/**
 * 落盘前**强制**断言日志无明文（fail-closed）。违反即抛、调用方据此**丢弃本次日志落盘**。
 * 与 settings / runtime-cache 断言解耦——本断言失败只影响日志路径（三文件、三队列、三断言完全分离）。
 */
export const assertNoPlaintextEventLog = (log: PersistedEventLog): void => {
  if (EVENT_LOG_PLAINTEXT_SENTINEL.test(JSON.stringify(log))) {
    throw new Error(
      "Refusing to persist the event log: serialized log contains a plaintext secret sentinel.",
    );
  }
};

// ---------------------------------------------------------------------------
// 切片校验（向后兼容读：版本范围校验 + 逐条结构校验，events 子树坏只弃该子树、不崩）
// ---------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === "string";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const EVENT_LEVELS: readonly EventLogEntry["level"][] = ["info", "ok", "warn", "fail"];

const isParamsRecord = (value: unknown): value is Record<string, string | number> =>
  isRecord(value) &&
  Object.values(value).every(
    (item) => isString(item) || (typeof item === "number" && Number.isFinite(item)),
  );

/** 单条结构化日志条目校验（messageKey 留宽松 string——旧版本改名键容忍，渲染期回显键名防崩）。 */
const isEventLogEntry = (value: unknown): value is EventLogEntry => {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.at) &&
    EVENT_LEVELS.includes(value.level as EventLogEntry["level"]) &&
    isString(value.messageKey) &&
    (value.params === undefined || isParamsRecord(value.params)) &&
    (value.tokenId === undefined || isString(value.tokenId))
  );
};

const isEventLogEntryArray = (value: unknown): value is EventLogEntry[] =>
  Array.isArray(value) && value.every(isEventLogEntry);

/**
 * 校验从 store 读回的原始值并**向后兼容读**（change 011 · TODO-S3，镜像 parsePersistedRuntimeCache 纪律）：
 *  ① `version` 必须是数值且在 `[1, EVENT_LOG_VERSION]`——非对象 / 非数值 / 未来版本才返 null（弃整片）；
 *  ② `events` 逐条结构校验：任一条目坏即弃 events 子树（回落 `[]`）、**不弃整片**（旧 message 形态条目
 *     缺 messageKey 自然判坏——结构化迁移走空默认，不冒充可渲染）；
 *  ③ `savedAt` 是元数据：非串容忍回落 `""`；
 *  ④ 返回切片 `version` 归一到 `EVENT_LOG_VERSION`。
 *
 * 首启（null/undefined）/ 整片损坏 → null（调用方走空默认 + 记日志，不崩、不伪造）。
 */
export const parsePersistedEventLog = (raw: unknown): PersistedEventLog | null => {
  if (!isRecord(raw)) return null;
  if (typeof raw.version !== "number" || raw.version < 1 || raw.version > EVENT_LOG_VERSION) {
    return null;
  }
  return {
    version: EVENT_LOG_VERSION,
    savedAt: isString(raw.savedAt) ? raw.savedAt : "",
    events: isEventLogEntryArray(raw.events) ? raw.events : [],
  };
};

// ---------------------------------------------------------------------------
// 可注入持久化端口：load / save（生产=Tauri store；测试=内存；非 Tauri=no-op）
// ---------------------------------------------------------------------------

/**
 * 日志持久化端口契约（镜像 `RuntimeCachePort` 范式、独立类型不复用）。
 * `load` 取回**原始**落盘值（`unknown`；null/undefined=首启/缺失）；`save` 落盘（调用方已 assert 无明文）。
 * 端口只管 IO——版本/结构校验在 `restoreEventLog` 经 `parsePersistedEventLog` 统一进行，
 * 明文断言在 `persistEventLog` 编排里统一前置（fail-closed）。
 */
export interface EventLogStorePort {
  load(): Promise<unknown>;
  save(log: PersistedEventLog): Promise<void>;
}

/**
 * 生产端口：经 Tauri store 插件落盘到 `app_data_dir/event-log.json`。
 * 懒加载并缓存 `Store` 句柄；`save()` 写 key 后显式 `store.save()` 落盘（沿 settings/runtime-cache 范式）。
 */
export const createTauriEventLogStore = (): EventLogStorePort => {
  let storePromise: Promise<Store> | undefined;
  const getStore = (): Promise<Store> => {
    if (!storePromise) {
      storePromise = storeLoad(EVENT_LOG_PATH, { defaults: {}, autoSave: false });
    }
    return storePromise;
  };

  return {
    async load() {
      const store = await getStore();
      return store.get<unknown>(EVENT_LOG_KEY);
    },
    async save(log) {
      const store = await getStore();
      await store.set(EVENT_LOG_KEY, log);
      await store.save();
    },
  };
};

/**
 * 内存端口（测试 / 非 Tauri 兜底 no-op）。不触真实 store 插件、不落任何磁盘。
 * `seed` 注入初始**原始值**（`unknown`——可注入损坏样例测容错）；
 * `saved` 暴露最后一次 `save()` 落盘的切片（测试据此断言内容正确 + 无明文）；从未保存为 null。
 */
export interface InMemoryEventLogStore extends EventLogStorePort {
  saved: PersistedEventLog | null;
}

export const createInMemoryEventLogStore = (seed: unknown = null): InMemoryEventLogStore => {
  let current: unknown = seed;
  const store: InMemoryEventLogStore = {
    saved: null,
    async load() {
      return current;
    },
    async save(log) {
      current = log;
      store.saved = log;
    },
  };
  return store;
};

/**
 * 解析当前运行时应使用的端口：Tauri 运行时 → 真实落盘；否则（浏览器 dev / 测试无注入）→
 * 内存端口（天然 no-op 落盘——非 Tauri 日志丢失无害，重启即重记）。
 */
export const createEventLogStore = (): EventLogStorePort =>
  isTauriRuntime() ? createTauriEventLogStore() : createInMemoryEventLogStore();

// ---------------------------------------------------------------------------
// 编排：落盘（前置 assert 无明文）/ 启动恢复（缺失/损坏/未来版本/抛错 → 空默认）
// ---------------------------------------------------------------------------

/**
 * 落盘编排：组切片 → **强制 assert 无明文** → 经端口 save。assert 失败即抛、**该次绝不落盘**
 * （fail-closed）；调用方（stateService 独立日志队列）catch 记日志，绝不抛给意图调用方、
 * 绝不波及 settings / runtime-cache 持久化路径。
 */
export const persistEventLog = async (
  port: EventLogStorePort,
  events: EventLogEntry[],
  now: Date,
): Promise<void> => {
  const log: PersistedEventLog = {
    version: EVENT_LOG_VERSION,
    savedAt: now.toISOString(),
    events,
  };
  assertNoPlaintextEventLog(log); // 安全铁律：哨兵命中即抛，下一行不执行。
  await port.save(log);
};

/**
 * 启动恢复编排：从端口读原始值 → `parsePersistedEventLog` 校验（向后兼容读）。
 * 文件缺失 / 损坏 / 未来版本 / load 抛错 → **空默认 + 记日志**（不崩、不伪造、不连坐 settings/cache 恢复）。
 */
export const restoreEventLog = async (port: EventLogStorePort): Promise<PersistedEventLog> => {
  let raw: unknown = null;
  try {
    raw = await port.load();
  } catch (error) {
    console.warn("Failed to load the persisted event log; starting with an empty log.", error);
    return emptyEventLog();
  }
  if (raw == null) {
    console.info("Persisted event log is absent; starting with an empty log.");
    return emptyEventLog();
  }
  const parsed = parsePersistedEventLog(raw);
  if (!parsed) {
    console.warn("Persisted event log is invalid or from a future version; starting with an empty log.");
    return emptyEventLog();
  }
  return parsed;
};
