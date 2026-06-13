/**
 * runtime-cache 持久化层单测（change 007-persist-check-results · TODO-G1，§6.1 覆盖点）。
 *
 * 契约（spec §3.3 新增第 15 条 / §3.4 新增断言）：
 *  - parse：版本范围校验 [1, RUNTIME_CACHE_VERSION] + 三子树逐项结构校验——单子树损坏只弃该子树、
 *    绝不弃整片；非对象/非数值版本/未来版本 → null（弃整片）；savedAt 元数据容忍。
 *  - assert：fail-closed 零明文哨兵（Bearer /sk- 同 settings 口径）；对 groupMonitor 真实
 *    probeMessage 形态零误杀（change §8 风险 1 验证——证实无冲突，无需收窄哨兵）。
 *  - extract：keyHealth 仅 live 闸 + 非全-unknown 过滤；probeResults/ratioHistory 整映射照存。
 *  - 端口：内存 seed 可注入任意原始值（含损坏样例）；save 后 saved 可见。
 *  - 编排：persist 前置断言（违反即抛、不落盘）；restore 缺失/损坏/未来版本/load 抛错 → 空默认不崩。
 */

import { describe, expect, it, vi } from "vitest";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type {
  DeployToolState,
  ProbeResult,
  RatioSample,
  TokenHealth,
} from "../lib/models";
import {
  RUNTIME_CACHE_KEY,
  RUNTIME_CACHE_PATH,
  RUNTIME_CACHE_VERSION,
  assertNoPlaintextRuntimeCache,
  createInMemoryRuntimeCacheStore,
  emptyRuntimeCache,
  extractRuntimeCache,
  parsePersistedRuntimeCache,
  persistRuntimeCache,
  restoreRuntimeCache,
  type PersistedRuntimeCache,
  type RuntimeCachePort,
} from "../lib/runtimeCache";

const fixedNow = new Date("2026-06-11T12:00:00.000Z");

/** 探针明文哨兵（与 stateService.test.ts PROBE_PLAINTEXT 同口径）——断言缓存层 fail-closed 捕获。 */
const PLAINTEXT_KEY = "sk-PROBE-PLAINTEXT-must-never-persist-zzz999";

/**
 * groupMonitor 真实 `probeMessage` 四种归因形态（groupMonitor.ts probeMessage 逐字摘录）——
 * change §8 风险 1 夹具：已脱敏 message 的合法形态**不得**误触哨兵（零误杀）。
 */
const REAL_PROBE_MESSAGES = [
  "分组连通正常（HTTP 200，34ms）。",
  "探针 key 无效（auth），未继续检测分组真实请求。",
  "分组真实请求不通（timeout，HTTP 504）。",
  "该分组没有可用探针 key，尚未检测真实请求。",
] as const;

const fakeProbeResult = (over: Partial<ProbeResult> = {}): ProbeResult => ({
  groupId: "openai-proxy",
  probeKeyId: "key_codex_fast_01",
  attribution: "healthy",
  dim1: { valid: true, availableModels: ["gpt-4.1-mini"], status: 200, latencyMs: 12 },
  dim2: { connected: true, model: "gpt-4.1-mini", status: 200, latencyMs: 34 },
  checkedAt: fixedNow.toISOString(),
  latencyMs: 46,
  message: REAL_PROBE_MESSAGES[0],
  ...over,
});

const fakeTokenHealth = (tokenId: string, over: Partial<TokenHealth> = {}): TokenHealth => ({
  keyValidity: {
    dimension: "key-validity",
    tokenId,
    status: "valid",
    checkedAt: fixedNow.toISOString(),
    latencyMs: 12,
    message: REAL_PROBE_MESSAGES[0],
  },
  groupRequest: {
    dimension: "group-real-request",
    tokenId,
    groupId: "openai-proxy",
    status: "ok",
    checkedAt: fixedNow.toISOString(),
    latencyMs: 34,
    model: "gpt-4.1-mini",
    message: REAL_PROBE_MESSAGES[0],
  },
  ...over,
});

const fakeRatioSample = (over: Partial<RatioSample> = {}): RatioSample => ({
  groupId: "openai-proxy",
  ratio: 1.5,
  capturedAt: fixedNow.toISOString(),
  ...over,
});

const fakeCache = (over: Partial<PersistedRuntimeCache> = {}): PersistedRuntimeCache => ({
  version: RUNTIME_CACHE_VERSION,
  savedAt: fixedNow.toISOString(),
  probeResults: { "openai-proxy": fakeProbeResult() },
  keyHealth: { key_codex_fast_01: fakeTokenHealth("key_codex_fast_01") },
  ratioHistory: { "openai-proxy": [fakeRatioSample()] },
  ...over,
});

/** 构造一个带探测/健康/倍率史的 live 态 state（extract 闸测试用）。 */
const liveStateWithResults = (over: Partial<DeployToolState> = {}): DeployToolState => {
  const base = createMockDeployNewApiState();
  return {
    ...base,
    dataSource: "live",
    probeResults: { "openai-proxy": fakeProbeResult() },
    ratioHistory: { "openai-proxy": [fakeRatioSample()] },
    ...over,
  };
};

// ---------------------------------------------------------------------------
// 常量（独立于 settings 切片——change-review P1-1 version 口径脱钩）
// ---------------------------------------------------------------------------

describe("runtimeCache · 常量与解耦 (change 007 · TODO-S1)", () => {
  it("uses an independent version starting at 1 and a dedicated store file/key (P1-1 脱钩)", () => {
    expect(RUNTIME_CACHE_VERSION).toBe(1);
    expect(RUNTIME_CACHE_PATH).toBe("runtime-cache.json");
    expect(RUNTIME_CACHE_PATH).not.toBe("settings.json"); // 与 settings 物理分文件
    expect(RUNTIME_CACHE_KEY).toBe("runtimeCache");
  });
});

// ---------------------------------------------------------------------------
// parse：版本范围 + 三子树逐项校验（单子树坏只弃该子树）
// ---------------------------------------------------------------------------

describe("runtimeCache · parsePersistedRuntimeCache (change 007 · TODO-S1 / AC-6 解析面)", () => {
  it("round-trips a valid cache (JSON serialize → parse, field-equal)", () => {
    const cache = fakeCache();
    const parsed = parsePersistedRuntimeCache(JSON.parse(JSON.stringify(cache)));
    expect(parsed).toEqual(cache);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["string", "corrupted-garbage"],
    ["number", 42],
    ["array", [1, 2, 3]],
  ])("returns null for a non-object raw value (%s)", (_label, raw) => {
    expect(parsePersistedRuntimeCache(raw)).toBeNull();
  });

  it.each([
    ["missing", undefined],
    ["non-numeric", "1"],
    ["below range", 0],
    ["future version", RUNTIME_CACHE_VERSION + 1],
  ])("returns null (discard whole) when version is %s", (_label, version) => {
    expect(parsePersistedRuntimeCache({ ...fakeCache(), version })).toBeNull();
  });

  it("drops ONLY a corrupt probeResults subtree, keeping keyHealth + ratioHistory (单子树不连坐)", () => {
    const raw = { ...fakeCache(), probeResults: { g: { groupId: 123, attribution: "weird" } } };
    const parsed = parsePersistedRuntimeCache(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.probeResults).toEqual({}); // 损坏子树弃用
    expect(parsed?.keyHealth.key_codex_fast_01).toBeDefined(); // 其余照常恢复
    expect(parsed?.ratioHistory["openai-proxy"]).toHaveLength(1);
  });

  it("drops ONLY a corrupt keyHealth subtree (entry missing a dimension)", () => {
    const raw = { ...fakeCache(), keyHealth: { k: { keyValidity: { dimension: "key-validity" } } } };
    const parsed = parsePersistedRuntimeCache(raw);
    expect(parsed?.keyHealth).toEqual({});
    expect(parsed?.probeResults["openai-proxy"]).toBeDefined();
    expect(parsed?.ratioHistory["openai-proxy"]).toHaveLength(1);
  });

  it("drops ONLY a corrupt ratioHistory subtree (non-array entry / illegal ratio)", () => {
    const nonArray = parsePersistedRuntimeCache({ ...fakeCache(), ratioHistory: { g: "not-an-array" } });
    expect(nonArray?.ratioHistory).toEqual({});
    expect(nonArray?.probeResults["openai-proxy"]).toBeDefined();

    const badRatio = parsePersistedRuntimeCache({
      ...fakeCache(),
      ratioHistory: { g: [{ groupId: "g", ratio: "fast", capturedAt: "t" }] },
    });
    expect(badRatio?.ratioHistory).toEqual({});
    expect(badRatio?.keyHealth.key_codex_fast_01).toBeDefined();
  });

  it("treats missing subtrees as empty maps (not a whole-slice discard)", () => {
    const parsed = parsePersistedRuntimeCache({ version: 1, savedAt: "t" });
    expect(parsed).toEqual({
      version: RUNTIME_CACHE_VERSION,
      savedAt: "t",
      probeResults: {},
      keyHealth: {},
      ratioHistory: {},
    });
  });

  it("tolerates a corrupt savedAt (metadata) without discarding business subtrees", () => {
    const parsed = parsePersistedRuntimeCache({ ...fakeCache(), savedAt: 12345 });
    expect(parsed?.savedAt).toBe("");
    expect(parsed?.probeResults["openai-proxy"]).toBeDefined();
  });

  it("accepts dim2:null (probe-key-invalid / unprobeable shape) and optional fields omitted", () => {
    const result = fakeProbeResult({ attribution: "unprobeable", dim2: null });
    const sample: RatioSample = { groupId: "g", ratio: "auto", capturedAt: "t" }; // perModel 省略
    const parsed = parsePersistedRuntimeCache(
      fakeCache({ probeResults: { g: result }, ratioHistory: { g: [sample] } }),
    );
    expect(parsed?.probeResults.g.dim2).toBeNull();
    expect(parsed?.ratioHistory.g[0].ratio).toBe("auto");
  });
});

// ---------------------------------------------------------------------------
// assert：fail-closed 零明文 + 真实 probeMessage 零误杀
// ---------------------------------------------------------------------------

describe("runtimeCache · assertNoPlaintextRuntimeCache (change 007 · TODO-S1 / AC-5 断言面)", () => {
  it("passes a clean cache (零明文 by design 的常规内容)", () => {
    expect(() => assertNoPlaintextRuntimeCache(fakeCache())).not.toThrow();
  });

  it("does NOT false-kill the real groupMonitor probeMessage shapes (§8 风险 1 夹具——无需收窄哨兵)", () => {
    // 四种归因 message（纯中文摘要 + errorKind 枚举 / HTTP 状态 / 延迟数字）全部通过哨兵——
    // 证实合法形态与哨兵零冲突，沿用 settings 同款（Bearer /sk-）哨兵、不收窄。
    for (const message of REAL_PROBE_MESSAGES) {
      const cache = fakeCache({
        probeResults: { g: fakeProbeResult({ message }) },
        keyHealth: {
          k: fakeTokenHealth("k", undefined),
        },
      });
      cache.keyHealth.k.keyValidity.message = message;
      cache.keyHealth.k.groupRequest.message = message;
      expect(() => assertNoPlaintextRuntimeCache(cache)).not.toThrow();
    }
  });

  it("throws (fail-closed) when any field carries an sk- key body", () => {
    const cache = fakeCache({
      probeResults: { g: fakeProbeResult({ message: `leak ${PLAINTEXT_KEY}` }) },
    });
    expect(() => assertNoPlaintextRuntimeCache(cache)).toThrow(/plaintext secret sentinel/);
  });

  it("throws (fail-closed) when any field carries a Bearer token", () => {
    const cache = fakeCache({
      keyHealth: {
        k: fakeTokenHealth("k"),
      },
    });
    cache.keyHealth.k.groupRequest.message = "Bearer abc123 leaked";
    expect(() => assertNoPlaintextRuntimeCache(cache)).toThrow(/plaintext secret sentinel/);
  });
});

// ---------------------------------------------------------------------------
// extract：live 闸 + 非全-unknown 过滤 + 整映射照存
// ---------------------------------------------------------------------------

describe("runtimeCache · extractRuntimeCache (change 007 · TODO-S1 / AC-8/AC-9 提取面)", () => {
  it("copies probeResults / ratioHistory as-is and stamps version/savedAt", () => {
    const state = liveStateWithResults();
    const cache = extractRuntimeCache(state, fixedNow);

    expect(cache.version).toBe(RUNTIME_CACHE_VERSION);
    expect(cache.savedAt).toBe(fixedNow.toISOString());
    expect(cache.probeResults).toEqual(state.probeResults);
    expect(cache.ratioHistory).toEqual(state.ratioHistory);
  });

  it("extracts keyHealth only when dataSource is live (mock 占位健康绝不入缓存, AC-9)", () => {
    const mockState = { ...liveStateWithResults(), dataSource: "mock" as const };
    expect(extractRuntimeCache(mockState, fixedNow).keyHealth).toEqual({});

    const undefinedSource = { ...liveStateWithResults(), dataSource: undefined };
    expect(extractRuntimeCache(undefinedSource, fixedNow).keyHealth).toEqual({});
  });

  it("includes only live keys with at least one non-unknown dimension (全-unknown 过滤)", () => {
    const base = liveStateWithResults();
    const probed = {
      ...base.keys[0],
      id: "k_probed",
      health: fakeTokenHealth("k_probed"),
    };
    const halfProbed = {
      ...base.keys[0],
      id: "k_half",
      health: fakeTokenHealth("k_half", {
        groupRequest: {
          dimension: "group-real-request",
          tokenId: "k_half",
          groupId: "g",
          status: "unknown",
          model: "",
          message: "not probed",
        },
      }),
    };
    const unprobed = {
      ...base.keys[0],
      id: "k_unknown",
      health: {
        keyValidity: {
          dimension: "key-validity" as const,
          tokenId: "k_unknown",
          status: "unknown" as const,
          message: "not probed",
        },
        groupRequest: {
          dimension: "group-real-request" as const,
          tokenId: "k_unknown",
          groupId: "g",
          status: "unknown" as const,
          model: "",
          message: "not probed",
        },
      },
    };
    const state = { ...base, keys: [probed, halfProbed, unprobed] };
    const cache = extractRuntimeCache(state, fixedNow);

    expect(Object.keys(cache.keyHealth).sort()).toEqual(["k_half", "k_probed"]);
    expect(cache.keyHealth.k_unknown).toBeUndefined(); // 两维全 unknown 不入缓存
  });

  it("never includes runtime-only fields (ratioEvents/events/balance/spend/loadState, AC-8)", () => {
    const serialized = JSON.stringify(extractRuntimeCache(liveStateWithResults(), fixedNow));
    expect(serialized).not.toContain('"ratioEvents"');
    expect(serialized).not.toContain('"events"');
    expect(serialized).not.toContain('"balance"');
    expect(serialized).not.toContain('"spend"');
    expect(serialized).not.toContain('"loadState"');
    expect(serialized).not.toContain('"backups"');
  });
});

// ---------------------------------------------------------------------------
// 端口：内存 seed / save 可见
// ---------------------------------------------------------------------------

describe("runtimeCache · 内存端口 (change 007 · TODO-S1)", () => {
  it("loads the injected seed (including corrupt raw values) and exposes the last saved cache", async () => {
    const store = createInMemoryRuntimeCacheStore("raw-garbage");
    expect(await store.load()).toBe("raw-garbage"); // seed 可为任意原始值（容错测试）
    expect(store.saved).toBeNull(); // seed ≠ saved

    const cache = fakeCache();
    await store.save(cache);
    expect(store.saved).toBe(cache);
    expect(await store.load()).toBe(cache);
  });
});

// ---------------------------------------------------------------------------
// 编排：persist（断言前置）/ restore（缺失/损坏/抛错 → 空默认）
// ---------------------------------------------------------------------------

describe("runtimeCache · persistRuntimeCache 编排 (change 007 · TODO-S1 / AC-5)", () => {
  it("extracts, asserts, then saves a clean live state", async () => {
    const store = createInMemoryRuntimeCacheStore();
    await persistRuntimeCache(store, liveStateWithResults(), fixedNow);

    expect(store.saved?.probeResults["openai-proxy"].attribution).toBe("healthy");
    expect(store.saved?.savedAt).toBe(fixedNow.toISOString());
  });

  it("throws on a poisoned state and never reaches save (fail-closed, 该次不落盘)", async () => {
    const store = createInMemoryRuntimeCacheStore();
    const saveSpy = vi.spyOn(store, "save");
    const poisoned = liveStateWithResults({
      probeResults: { g: fakeProbeResult({ message: `Bearer ${PLAINTEXT_KEY}` }) },
    });

    await expect(persistRuntimeCache(store, poisoned, fixedNow)).rejects.toThrow(
      /plaintext secret sentinel/,
    );
    expect(saveSpy).not.toHaveBeenCalled();
    expect(store.saved).toBeNull();
  });
});

describe("runtimeCache · restoreRuntimeCache 编排 (change 007 · TODO-S1 / AC-6)", () => {
  it("returns the parsed cache for a valid stored value", async () => {
    const cache = fakeCache();
    const store = createInMemoryRuntimeCacheStore(cache);
    expect(await restoreRuntimeCache(store)).toEqual(cache);
  });

  it("returns the empty default when the cache is absent (首启)", async () => {
    const store = createInMemoryRuntimeCacheStore(null);
    expect(await restoreRuntimeCache(store)).toEqual(emptyRuntimeCache());
  });

  it("returns the empty default + logs when the cache is corrupt or from a future version", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await restoreRuntimeCache(createInMemoryRuntimeCacheStore("corrupted"))).toEqual(
        emptyRuntimeCache(),
      );
      expect(
        await restoreRuntimeCache(
          createInMemoryRuntimeCacheStore(fakeCache({ version: RUNTIME_CACHE_VERSION + 1 })),
        ),
      ).toEqual(emptyRuntimeCache());
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns the empty default + logs when load() throws (不崩、不伪造)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const throwingPort: RuntimeCachePort = {
        load: async () => {
          throw new Error("store unavailable");
        },
        save: async () => {},
      };
      expect(await restoreRuntimeCache(throwingPort)).toEqual(emptyRuntimeCache());
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
