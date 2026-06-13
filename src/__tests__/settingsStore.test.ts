import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import { resolveHomeConfigPaths } from "../lib/platformPaths";
import { DeployToolStateService, type StateServiceOptions } from "../lib/stateService";
import {
  PERSISTED_SETTINGS_VERSION,
  assertNoPlaintextSettings,
  createInMemorySettingsStore,
  createSettingsStore,
  extractPersistedSettings,
  mergePersistedIntoState,
  parsePersistedSettings,
  persistSettings,
  restoreSettings,
  type PersistedSettings,
  type SettingsStorePort,
  type UiPreferences,
} from "../lib/settingsStore";
import type { GroupWatchConfig } from "../lib/models";

const fixedNow = new Date("2026-06-04T12:00:00.000Z");

const paths = resolveHomeConfigPaths({ platform: "linux", homeDir: "/home/ada", now: fixedNow });

const baseUi: UiPreferences = { theme: "light", language: "zh" };

class FakeStorage {
  private map = new Map<string, string>();

  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const installFakeBrowserWindow = () => {
  const win = { localStorage: new FakeStorage() };
  (globalThis as unknown as { window: typeof win }).window = win;
  return win;
};

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

/** 一个合法（无明文）的持久化切片夹具——accessTokenRef 是 secure: 指针，绝非裸 token。 */
const validSlice = (overrides: Partial<PersistedSettings> = {}): PersistedSettings => ({
  version: PERSISTED_SETTINGS_VERSION,
  server: {
    id: "local-deploy-newapi",
    displayName: "deploy-api",
    baseUrl: "https://restored.example.com",
    userId: "user_restored",
    accessTokenRef: "secure:deploy-newapi/access-token",
  },
  theme: "light",
  language: "zh",
  quotaThresholds: { redUsd: 7, yellowUsd: 42 },
  clientPaths: { claude: "/restored/claude.json", codex: "/restored/codex.toml" },
  autoStart: false,
  ...overrides,
});

const createService = (overrides: Partial<StateServiceOptions> = {}) =>
  new DeployToolStateService({
    initialState: createMockDeployNewApiState(),
    now: () => fixedNow,
    paths: resolveHomeConfigPaths({ platform: "linux", homeDir: "/home/ada", now: fixedNow }),
    // 默认注入内存 store，避免任何测试触真实 store 插件 / 真实 invoke。
    settingsStore: createInMemorySettingsStore(),
    ...overrides,
  });

// ===========================================================================
// 纯映射：抽取切片 / merge 恢复（fix 设置不持久化）。
// ===========================================================================

describe("settingsStore · 抽取持久化切片 (extractPersistedSettings)", () => {
  it("抽取连接配置(非密) + UI偏好 + 阈值 + 客户端路径 + 自启，且只含安全字段", () => {
    const state = createMockDeployNewApiState();
    const slice = extractPersistedSettings(state, baseUi);

    // 契约：切片承载所有该持久化的设置字段。
    expect(slice.version).toBe(PERSISTED_SETTINGS_VERSION);
    expect(slice.server.baseUrl).toBe("https://direct.deploy-api.com/");
    expect(slice.server.userId).toBe("user_1024");
    expect(slice.server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    expect(slice.theme).toBe("light");
    expect(slice.language).toBe("zh");
    expect(slice.quotaThresholds).toEqual({ redUsd: 10, yellowUsd: 50 });
    expect(slice.clientPaths.claude).toBe(state.clients.claude.configPath);
    expect(slice.clientPaths.codex).toBe(state.clients.codex.configPath);
    expect(slice.autoStart).toBe(true);
    expect(slice.watchedKeyIds).toEqual(["key_claude_prod_main", "key_codex_fast_01", "key_backup_ha"]);
  });

  it("不含任何运行态读快照/事件/loadState 字段（只持久化设置子集）", () => {
    const state = createMockDeployNewApiState();
    const slice = extractPersistedSettings(state, baseUi);
    const keys = Object.keys(slice);

    // 契约：运行态字段绝不入切片。
    expect(keys).not.toContain("keys");
    expect(keys).not.toContain("balance");
    expect(keys).not.toContain("spend");
    expect(keys).not.toContain("events");
    expect(keys).not.toContain("groups");
    expect(keys).not.toContain("loadState");
    expect(keys).not.toContain("backups");
  });
});

describe("settingsStore · merge 恢复进默认初值 (mergePersistedIntoState)", () => {
  it("用切片覆盖 server非密子集/阈值/客户端路径/自启，运行态保留默认", () => {
    const defaults = createMockDeployNewApiState();
    const merged = mergePersistedIntoState(defaults, validSlice());

    expect(merged.server.baseUrl).toBe("https://restored.example.com");
    expect(merged.server.userId).toBe("user_restored");
    expect(merged.server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    expect(merged.watch.quotaThresholds).toEqual({ redUsd: 7, yellowUsd: 42 });
    expect(merged.watch.autoStart).toBe(false);
    expect(merged.clients.claude.configPath).toBe("/restored/claude.json");
    expect(merged.clients.codex.configPath).toBe("/restored/codex.toml");
    // 运行态保留默认（keys/groups 不被切片影响）。
    expect(merged.keys).toEqual(defaults.keys);
    expect(merged.groups).toEqual(defaults.groups);
  });

  it("uses persisted watchedKeyIds to restore key watch flags and enabledTokenIds", () => {
    const defaults = createMockDeployNewApiState();
    const merged = mergePersistedIntoState(
      defaults,
      validSlice({ watchedKeyIds: ["key_research_limit"] }),
    );

    expect(merged.watch.enabledTokenIds).toEqual(["key_research_limit"]);
    expect(merged.keys.find((key) => key.id === "key_research_limit")?.watched).toBe(true);
    expect(merged.keys.find((key) => key.id === "key_claude_prod_main")?.watched).toBe(false);
  });
});

// ===========================================================================
// 安全铁律：落盘前断言无明文（最高优先）。
// ===========================================================================

describe("settingsStore · 无明文断言 (assertNoPlaintextSettings)", () => {
  it("accessTokenRef 为 secure: 指针时通过", () => {
    expect(() => assertNoPlaintextSettings(validSlice())).not.toThrow();
  });

  it("accessTokenRef 为空串时通过（未配置 token）", () => {
    expect(() =>
      assertNoPlaintextSettings(validSlice({ server: { ...validSlice().server, accessTokenRef: "" } })),
    ).not.toThrow();
  });

  it("accessTokenRef 为裸 token（无 secure: 前缀）时抛、绝不放行落盘", () => {
    const leaky = validSlice({
      server: { ...validSlice().server, accessTokenRef: "sk-RAW-TOKEN-leak-abcdef1234567890" },
    });
    expect(() => assertNoPlaintextSettings(leaky)).toThrow(/secure:/);
  });

  it("切片任意字段意外携带 Bearer/sk- 明文哨兵时抛（纵深防御）", () => {
    // 哨兵藏进一个非密字段（baseUrl）——序列化扫描必须命中并拒绝。
    const leaky = validSlice({
      server: { ...validSlice().server, baseUrl: "https://x?h=Bearer sk-deadbeefdeadbeef" },
    });
    expect(() => assertNoPlaintextSettings(leaky)).toThrow(/plaintext/);
  });
});

// ===========================================================================
// 切片校验：首启/版本不符/损坏 → null（走默认）。
// ===========================================================================

describe("settingsStore · 切片校验 (parsePersistedSettings)", () => {
  it("合法当前版本切片 → 原样返回", () => {
    expect(parsePersistedSettings(validSlice())).toEqual(validSlice());
  });

  it("合法 version 3 watchedKeyIds → 返回密钥关注列表", () => {
    expect(parsePersistedSettings(validSlice({ watchedKeyIds: ["key_codex_fast_01"] }))?.watchedKeyIds).toEqual([
      "key_codex_fast_01",
    ]);
  });

  it("坏 watchedKeyIds 只省略该字段，不丢公共设置", () => {
    const parsed = parsePersistedSettings(
      validSlice({ watchedKeyIds: [42] as unknown as string[] }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.watchedKeyIds).toBeUndefined();
    expect(parsed?.server.baseUrl).toBe("https://restored.example.com");
  });

  it("首启（null）→ null", () => {
    expect(parsePersistedSettings(null)).toBeNull();
    expect(parsePersistedSettings(undefined)).toBeNull();
  });

  it("版本不符 → null（走默认，不做复杂迁移）", () => {
    expect(parsePersistedSettings(validSlice({ version: PERSISTED_SETTINGS_VERSION + 1 }))).toBeNull();
    expect(parsePersistedSettings(validSlice({ version: 0 }))).toBeNull();
  });

  it("结构损坏（缺字段/类型错）→ null", () => {
    expect(parsePersistedSettings({ version: PERSISTED_SETTINGS_VERSION })).toBeNull();
    expect(
      parsePersistedSettings(validSlice({ theme: "neon" as unknown as "dark" })),
    ).toBeNull();
    expect(
      parsePersistedSettings(validSlice({ autoStart: "yes" as unknown as boolean })),
    ).toBeNull();
  });
});

// ===========================================================================
// 编排：落盘（assert 前置）/ 恢复初值。注入内存 store，不触真实插件。
// ===========================================================================

describe("settingsStore · 落盘编排 (persistSettings)", () => {
  it("落盘切片正确且无明文：内存 store 收到的 saved 与抽取切片一致", async () => {
    const store = createInMemorySettingsStore();
    const state = createMockDeployNewApiState();
    await persistSettings(store, state, baseUi);

    expect(store.saved).not.toBeNull();
    expect(store.saved).toEqual(extractPersistedSettings(state, baseUi));
    // 无明文哨兵。
    expect(JSON.stringify(store.saved)).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
  });

  it("抽取出的切片带裸 token 时拒绝落盘（assert 失败、store 未被写入）", async () => {
    const store = createInMemorySettingsStore();
    const state = createMockDeployNewApiState();
    // 污染 server.accessTokenRef 为裸 token。
    state.server.accessTokenRef = "sk-RAW-must-never-persist-0123456789";

    await expect(persistSettings(store, state, baseUi)).rejects.toThrow(/secure:/);
    // fail-closed：拒绝后绝不落盘。
    expect(store.saved).toBeNull();
  });
});

describe("settingsStore · 启动恢复编排 (restoreSettings)", () => {
  it("已存切片 → merge 进默认 + 取出 UI 偏好 + restored:true", async () => {
    const store = createInMemorySettingsStore(validSlice());
    const defaults = createMockDeployNewApiState();
    const result = await restoreSettings(store, defaults);

    expect(result.restored).toBe(true);
    expect(result.state.server.baseUrl).toBe("https://restored.example.com");
    expect(result.ui).toEqual({ theme: "light", language: "zh" });
  });

  it("首启（store 空）→ 默认 state + 默认 UI 偏好 + restored:false", async () => {
    const store = createInMemorySettingsStore(null);
    const defaults = createMockDeployNewApiState();
    const result = await restoreSettings(store, defaults);

    expect(result.restored).toBe(false);
    expect(result.state).toBe(defaults); // 原样返回默认（未 merge）。
    expect(result.ui).toEqual({ theme: "dark", language: "en" });
  });

  it("store.load 抛错 → 走默认、不崩启动 (restored:false)", async () => {
    const store = {
      load: vi.fn(async () => {
        throw new Error("store unavailable");
      }),
      save: vi.fn(async () => {}),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const defaults = createMockDeployNewApiState();
    const result = await restoreSettings(store, defaults);

    expect(result.restored).toBe(false);
    expect(result.state).toBe(defaults);
  });
});

describe("settingsStore · browser fallback persistence", () => {
  it("createSettingsStore uses browser localStorage so watchedKeyIds survive a page refresh", async () => {
    installFakeBrowserWindow();
    const writer = createSettingsStore();
    await writer.save(validSlice({ watchedKeyIds: ["key_research_limit"] }));

    const reader = createSettingsStore();
    const raw = await reader.load();
    const parsed = parsePersistedSettings(raw);

    expect(parsed?.watchedKeyIds).toEqual(["key_research_limit"]);
  });
});

// ===========================================================================
// stateService 集成：变更落盘 + 启动恢复 + 零明文。注入内存 store。
// ===========================================================================

describe("DeployToolStateService · 设置持久化集成 (fix 设置不持久化)", () => {
  it("updateServerProfile 触发落盘，切片含 secretRef 指针且无明文", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore, uiPreferences: baseUi });

    service.updateServerProfile({ baseUrl: "https://new.example.com", userId: "user_new" });
    // persist 是 fire-and-forget——让微任务跑完。
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsStore.saved?.server.baseUrl).toBe("https://new.example.com");
    expect(settingsStore.saved?.server.userId).toBe("user_new");
    // accessTokenRef 仍是 secure: 指针（来自 mock 初值），绝无明文。
    expect(settingsStore.saved?.server.accessTokenRef).toMatch(/^secure:/);
    expect(JSON.stringify(settingsStore.saved)).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
  });

  it("updateWatchConfig（额度阈值/自启）触发落盘", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore, uiPreferences: baseUi });

    service.updateWatchConfig({ autoStart: false, quotaThresholds: { redUsd: 3, yellowUsd: 8 } });
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsStore.saved?.autoStart).toBe(false);
    expect(settingsStore.saved?.quotaThresholds).toEqual({ redUsd: 3, yellowUsd: 8 });
  });

  it("toggleWatch triggers persistence for watchedKeyIds", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore, uiPreferences: baseUi });

    service.toggleWatch("key_research_limit", true);
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsStore.saved?.watchedKeyIds).toContain("key_research_limit");
    expect(settingsStore.saved?.watchedKeyIds).toContain("key_claude_prod_main");
  });

  it("★反丢失回归 (fix 2026-06-12): 启动序「restore → setUiPreferences 落盘」发生在真实 keys 加载前，绝不把 watchedKeyIds 抹成 []", async () => {
    // 复现真机丢失链路：用户关注了真实 token id（与 mock key id 零匹配）→ 重启恢复 → App 启动序
    // 在 loadFromServer 之前就 setUiPreferences 触发落盘——此刻 state.keys 仍是 mock 占位。
    // 修前：extract 从 keys 投影 → [] 写盘抹掉列表（本会话内存正常、再下次重启即丢）。
    // 修后：extract 读 watch.enabledTokenIds（恢复已回灌）→ 原列表原样写回。
    const realTokenIds = ["152", "160"]; // 真实后端 token id 形态，不存在于 mock keys
    const settingsStore = createInMemorySettingsStore(validSlice({ watchedKeyIds: realTokenIds }));
    const service = createService({ settingsStore });

    const restored = await service.restoreFromStore();
    expect(restored.restored).toBe(true);
    // 真实启动序：恢复完成 → 立刻 setUiPreferences（无条件落盘）→（loadFromServer 尚未发生）。
    service.setUiPreferences({ theme: "dark", language: "zh" });
    await service.flushSettings();

    expect(settingsStore.saved?.watchedKeyIds).toEqual(realTokenIds);
  });

  it("flushSettings waits for queued key and group watch persistence before quit", async () => {
    const saved: PersistedSettings[] = [];
    const saveResolvers: Array<() => void> = [];
    const settingsStore: SettingsStorePort = {
      async load() {
        return null;
      },
      async save(settings) {
        await new Promise<void>((resolve) => {
          saveResolvers.push(resolve);
        });
        saved.push(settings);
      },
    };
    const service = createService({ settingsStore, uiPreferences: baseUi });

    service.toggleWatch("key_research_limit", true);
    service.toggleGroupWatch("openai-proxy", true);
    const flushed = service.flushSettings();
    const waitForSaveToStart = async (count: number) => {
      for (let attempt = 0; attempt < 10 && saveResolvers.length < count; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    };

    await waitForSaveToStart(1);
    expect(saved).toHaveLength(0);
    expect(saveResolvers).toHaveLength(1);

    saveResolvers.shift()?.();
    await waitForSaveToStart(1);
    expect(saveResolvers).toHaveLength(1);

    saveResolvers.shift()?.();
    await flushed;

    expect(saved).toHaveLength(2);
    expect(saved.at(-1)?.watchedKeyIds).toContain("key_research_limit");
    expect(saved.at(-1)?.groupWatch?.["openai-proxy"].watched).toBe(true);
  });

  it("updateClientConfigPath 触发落盘", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore, uiPreferences: baseUi });

    service.updateClientConfigPath("claude", "/tmp/claude/settings.json");
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsStore.saved?.clientPaths.claude).toBe("/tmp/claude/settings.json");
  });

  it("setUiPreferences（theme/language）触发落盘", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore });

    service.setUiPreferences({ theme: "light", language: "zh" });
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsStore.saved?.theme).toBe("light");
    expect(settingsStore.saved?.language).toBe("zh");
  });

  it("restoreFromStore 把已存切片 merge 进 state（连接配置/阈值/路径/自启），并广播一次", async () => {
    const settingsStore = createInMemorySettingsStore(validSlice());
    const service = createService({ settingsStore });
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const result = await service.restoreFromStore();
    const snapshot = service.getSnapshot();

    expect(result.restored).toBe(true);
    expect(snapshot.server.baseUrl).toBe("https://restored.example.com");
    expect(snapshot.watch.quotaThresholds).toEqual({ redUsd: 7, yellowUsd: 42 });
    expect(snapshot.watch.autoStart).toBe(false);
    expect(snapshot.clients.claude.configPath).toBe("/restored/claude.json");
    expect(broadcasts).toBe(1);
  });

  it("restoreFromStore 后 apply-plan 使用恢复出的客户端路径（paths 已回写）", async () => {
    const settingsStore = createInMemorySettingsStore(validSlice());
    const service = createService({ settingsStore });
    await service.restoreFromStore();

    // 恢复出的 claude 路径应被 apply-plan 采用（证明 this.paths 已回写、不被平台默认覆盖）。
    const plan = service.applyToClient("claude", "key_claude_prod_main");
    expect(plan.configPath).toBe("/restored/claude.json");
  });

  it("restoreFromStore 首启（store 空）→ 不改 state、不广播、restored:false", async () => {
    const settingsStore = createInMemorySettingsStore(null);
    const service = createService({ settingsStore });
    const before = service.getSnapshot();
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const result = await service.restoreFromStore();

    expect(result.restored).toBe(false);
    expect(service.getSnapshot()).toBe(before); // 引用未变（未 merge）。
    expect(broadcasts).toBe(0);
  });

  it("版本不符的已存切片 → 走默认（不 merge），restored:false", async () => {
    const settingsStore = createInMemorySettingsStore(
      validSlice({ version: PERSISTED_SETTINGS_VERSION + 99 }),
    );
    const service = createService({ settingsStore });
    const before = service.getSnapshot();

    const result = await service.restoreFromStore();

    expect(result.restored).toBe(false);
    // 连接配置仍是 mock 默认（未被版本不符切片污染）。
    expect(service.getSnapshot().server.baseUrl).toBe(before.server.baseUrl);
  });

  it("零泄露端到端：完整变更→落盘流程，saved 切片绝无明文 token / 完整 Key", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore, uiPreferences: baseUi });

    // 模拟一轮真实设置变更（连接 + 阈值 + 路径 + UI）。
    service.updateServerProfile({
      baseUrl: "https://e2e.example.com",
      userId: "user_e2e",
      accessTokenRef: "secure:deploy-newapi/access-token",
    });
    service.updateWatchConfig({ quotaThresholds: { redUsd: 5, yellowUsd: 9 } });
    service.updateClientConfigPath("codex", "/e2e/codex.toml");
    service.setUiPreferences({ theme: "dark", language: "en" });
    await Promise.resolve();
    await Promise.resolve();

    const dump = JSON.stringify(settingsStore.saved);
    // 安全铁律：落盘内容无明文哨兵。
    expect(dump).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
    // accessTokenRef 是指针不是裸 token。
    expect(settingsStore.saved?.server.accessTokenRef).toMatch(/^secure:/);
  });
});

// ===========================================================================
// change 006-group-watch-state — 持久化纳入 groupWatch + version 1→2 向后兼容读（★ 修数据丢失级回归）。
// 核心契约：① bump VERSION=2；② extract/merge 接 groupWatch；③ ★ v1 切片恢复时连接配置完整保留、不弃整片
//   （反 bug 回归——对照修前 `version !== VERSION → return null`）；④ v2 切片含 groupWatch 完整恢复；
//   ⑤ 未来版本/坏骨架走默认；⑥ v2 但 groupWatch 坏 → 公共字段仍回灌、groupWatch 省略、不弃整片；
//   ⑦ groupWatch 全 id/bool/number/string、无凭据，过 assertNoPlaintextSettings 兜底。
// ===========================================================================

/** 合法的持久化 groupWatch 子树夹具（全 id/bool/number/string、probeKeyId 是 token id 非明文）。 */
const validGroupWatch = (): Record<string, GroupWatchConfig> => ({
  g1: { groupId: "g1", watched: true, probeKeyId: "t-abc123", probeModel: "m-lite" },
  g2: { groupId: "g2", watched: false },
});

/** v1 切片夹具（version:1、无 groupWatch）——模拟老用户落盘值。 */
const v1Slice = (overrides: Partial<PersistedSettings> = {}): unknown => {
  const slice = validSlice({ version: 1, ...overrides });
  // v1 落盘里根本没有 groupWatch 字段（validSlice 也不带，显式删以贴近真实 v1 形态）。
  const { groupWatch: _omitGroupWatch, watchedKeyIds: _omitWatchedKeyIds, ...rest } = slice;
  void _omitGroupWatch;
  void _omitWatchedKeyIds;
  return rest;
};

describe("settingsStore · version bump + groupWatch 切片 (change 006 · TODO-P1)", () => {
  it("PERSISTED_SETTINGS_VERSION is 4 (3→4: fix 2026-06-12 全局超时 timeoutMs 进切片)", () => {
    expect(PERSISTED_SETTINGS_VERSION).toBe(4);
  });

  it("extractPersistedSettings includes groupWatch (= state.groupWatch)", () => {
    const state = createMockDeployNewApiState();
    state.groupWatch = validGroupWatch();
    const slice = extractPersistedSettings(state, baseUi);
    expect(slice.groupWatch).toEqual(validGroupWatch());
  });

  it("extractPersistedSettings carries an empty groupWatch when state has none", () => {
    const slice = extractPersistedSettings(createMockDeployNewApiState(), baseUi);
    expect(slice.groupWatch).toEqual({});
  });

  it("mergePersistedIntoState applies persisted groupWatch when present", () => {
    const defaults = createMockDeployNewApiState();
    const merged = mergePersistedIntoState(defaults, validSlice({ groupWatch: validGroupWatch() }));
    expect(merged.groupWatch).toEqual(validGroupWatch());
  });

  it("mergePersistedIntoState falls back to defaults.groupWatch when persisted has none", () => {
    const defaults = createMockDeployNewApiState();
    defaults.groupWatch = { seeded: { groupId: "seeded", watched: true } };
    // 切片无 groupWatch（v1 / 兼容读未收）→ 回落 defaults.groupWatch。
    const merged = mergePersistedIntoState(defaults, validSlice());
    expect(merged.groupWatch).toEqual(defaults.groupWatch);
  });
});

describe("settingsStore · version 1→2 向后兼容读 (change 006 · TODO-P2 / AC-Persist-1..5)", () => {
  it("★ AC-Persist-1 (反 bug 回归): v1 切片 → 公共字段完整回灌、groupWatch 省略、version 归一到 2、不 return null", () => {
    // 这是修 settingsStore.ts 旧 `version !== VERSION → return null` 数据丢失 bug 的核心回归：
    // 修前 v1 切片在 bump 到 2 后会被整片弃用（清掉连接配置）；修后必须完整保留公共连接配置。
    const parsed = parsePersistedSettings(v1Slice());

    expect(parsed).not.toBeNull();
    // ★ 连接配置（baseUrl/userId/accessTokenRef 指针）完整保留——不被清空。
    expect(parsed?.server.baseUrl).toBe("https://restored.example.com");
    expect(parsed?.server.userId).toBe("user_restored");
    expect(parsed?.server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    // theme / language / 阈值 / 客户端路径 / autoStart 完整保留。
    expect(parsed?.theme).toBe("light");
    expect(parsed?.language).toBe("zh");
    expect(parsed?.quotaThresholds).toEqual({ redUsd: 7, yellowUsd: 42 });
    expect(parsed?.clientPaths).toEqual({ claude: "/restored/claude.json", codex: "/restored/codex.toml" });
    expect(parsed?.autoStart).toBe(false);
    // version 归一到当前；groupWatch/watchedKeyIds/timeoutMs 省略（v1 无这些字段）。
    expect(parsed?.version).toBe(PERSISTED_SETTINGS_VERSION);
    expect(parsed?.groupWatch).toBeUndefined();
    expect(parsed?.watchedKeyIds).toBeUndefined();
    expect(parsed?.timeoutMs).toBeUndefined();
  });

  it("AC-Persist-2: v2 切片含合法 groupWatch → 公共字段 + groupWatch 完整恢复", () => {
    const parsed = parsePersistedSettings(validSlice({ version: 2, groupWatch: validGroupWatch() }));
    expect(parsed).not.toBeNull();
    expect(parsed?.groupWatch).toEqual(validGroupWatch());
    expect(parsed?.server.baseUrl).toBe("https://restored.example.com");
  });

  it("AC-Persist-4: 未来版本 (version 5) → return null 走默认", () => {
    expect(parsePersistedSettings(validSlice({ version: 5 }))).toBeNull();
  });

  // fix 2026-06-12 全局超时（version 3→4）：timeoutMs 进切片 + 向后兼容读 + 非法值回落。
  describe("version 4 · 全局超时 timeoutMs", () => {
    it("extractPersistedSettings 携带 watch.timeoutMs（默认 60s）", () => {
      const slice = extractPersistedSettings(createMockDeployNewApiState(), baseUi);
      expect(slice.timeoutMs).toBe(60_000);
    });

    it("v4 切片含合法 timeoutMs → 解析回灌；merge 覆盖 watch.timeoutMs", () => {
      const parsed = parsePersistedSettings(validSlice({ timeoutMs: 120_000 }));
      expect(parsed?.timeoutMs).toBe(120_000);
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsed!);
      expect(merged.watch.timeoutMs).toBe(120_000);
    });

    it("v3 旧切片（无 timeoutMs）→ 省略；merge 回落默认 60s（不弃整片）", () => {
      const { timeoutMs: _omit, ...v3 } = validSlice({ version: 3 });
      void _omit;
      const parsed = parsePersistedSettings(v3);
      expect(parsed).not.toBeNull();
      expect(parsed?.timeoutMs).toBeUndefined();
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsed!);
      expect(merged.watch.timeoutMs).toBe(60_000);
    });

    it("timeoutMs 非法（<1000 / 非数值）→ 省略回落默认，不污染切片", () => {
      expect(parsePersistedSettings(validSlice({ timeoutMs: 500 }))?.timeoutMs).toBeUndefined();
      expect(
        parsePersistedSettings(validSlice({ timeoutMs: "60s" as unknown as number }))?.timeoutMs,
      ).toBeUndefined();
    });

    // 010 节奏简化：全局探测频率进切片 + 旧字段（refreshIntervalMs / per-group probeIntervalMs）兼容剥除。
    it("probeIntervalMs round-trip：extract 携带（默认 60s）→ parse 回灌 → merge 覆盖 watch", () => {
      expect(extractPersistedSettings(createMockDeployNewApiState(), baseUi).probeIntervalMs).toBe(60_000);
      const parsed = parsePersistedSettings(validSlice({ probeIntervalMs: 120_000 }));
      expect(parsed?.probeIntervalMs).toBe(120_000);
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsed!);
      expect(merged.watch.probeIntervalMs).toBe(120_000);
    });

    it("probeIntervalMs 非法（<15000）→ 省略回落默认 60s", () => {
      expect(parsePersistedSettings(validSlice({ probeIntervalMs: 5_000 }))?.probeIntervalMs).toBeUndefined();
      const merged = mergePersistedIntoState(
        createMockDeployNewApiState(),
        parsePersistedSettings(validSlice({ probeIntervalMs: 5_000 }))!,
      );
      expect(merged.watch.probeIntervalMs).toBe(60_000);
    });

    // change 011-event-log-system · TODO-S6：日志保留策略进 v4 切片（version 仍 4——同日未发布，可选兼容读）。
    it("logMaxEntries/logMaxAgeDays round-trip：extract 携带（默认 1000/7）→ parse 回灌 → merge 覆盖 watch", () => {
      const extracted = extractPersistedSettings(createMockDeployNewApiState(), baseUi);
      expect(extracted.logMaxEntries).toBe(1000);
      expect(extracted.logMaxAgeDays).toBe(7);

      const parsed = parsePersistedSettings(validSlice({ logMaxEntries: 5000, logMaxAgeDays: 30 }));
      expect(parsed?.logMaxEntries).toBe(5000);
      expect(parsed?.logMaxAgeDays).toBe(30);
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsed!);
      expect(merged.watch.logMaxEntries).toBe(5000);
      expect(merged.watch.logMaxAgeDays).toBe(30);
    });

    it("logMaxEntries/logMaxAgeDays 缺失或非法 → 省略回落默认 1000/7（不弃整片）", () => {
      // 旧 v4 切片（无这两个键）→ 省略，merge 回落默认。
      const { logMaxEntries: _e, logMaxAgeDays: _d, ...legacyV4 } = validSlice();
      void _e;
      void _d;
      const parsedLegacy = parsePersistedSettings(legacyV4);
      expect(parsedLegacy).not.toBeNull();
      expect(parsedLegacy?.logMaxEntries).toBeUndefined();
      expect(parsedLegacy?.logMaxAgeDays).toBeUndefined();
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsedLegacy!);
      expect(merged.watch.logMaxEntries).toBe(1000);
      expect(merged.watch.logMaxAgeDays).toBe(7);

      // 非法值（越界 / 非整数 / 非数值）→ 各自省略，与 withWatchConfig 同口径。
      expect(parsePersistedSettings(validSlice({ logMaxEntries: 99 }))?.logMaxEntries).toBeUndefined();
      expect(parsePersistedSettings(validSlice({ logMaxEntries: 10_001 }))?.logMaxEntries).toBeUndefined();
      expect(parsePersistedSettings(validSlice({ logMaxAgeDays: 0 }))?.logMaxAgeDays).toBeUndefined();
      expect(parsePersistedSettings(validSlice({ logMaxAgeDays: 91 }))?.logMaxAgeDays).toBeUndefined();
      expect(
        parsePersistedSettings(validSlice({ logMaxAgeDays: "7d" as unknown as number }))?.logMaxAgeDays,
      ).toBeUndefined();
    });

    it("旧切片遗留键被剥除：根级 refreshIntervalMs 被忽略；groupWatch 条目内 probeIntervalMs(010)/probeEnabled(012) 在 merge 时剥除", () => {
      const legacy = {
        ...validSlice({
          groupWatch: {
            g1: {
              groupId: "g1",
              watched: true,
              probeEnabled: true, // 已退场的 per-group 启停（旧落盘数据形态，012）
              probeKeyId: "t-1",
              probeIntervalMs: 90_000, // 已退场的 per-group 频率（旧落盘数据形态，010）
            } as unknown as PersistedSettings["groupWatch"] extends Record<string, infer V> | undefined ? V : never,
          },
        }),
        refreshIntervalMs: 45_000, // 已退场的额度刷新频率（旧落盘数据形态）
      };
      const parsed = parsePersistedSettings(legacy);
      expect(parsed).not.toBeNull(); // 不弃整片（守卫容忍退场字段）
      expect((parsed as unknown as Record<string, unknown>).refreshIntervalMs).toBeUndefined();
      const merged = mergePersistedIntoState(createMockDeployNewApiState(), parsed!);
      expect(merged.groupWatch.g1).toEqual({
        groupId: "g1",
        watched: true,
        probeKeyId: "t-1",
      }); // probeIntervalMs/probeEnabled 已剥除，不再随后续落盘跟车
    });
  });

  it("AC-Persist-4: version 非数值 → return null", () => {
    expect(parsePersistedSettings(validSlice({ version: "2" as unknown as number }))).toBeNull();
  });

  it("AC-Persist-4: 公共字段骨架损坏 (server 缺字段) → return null（即便 version 合法）", () => {
    const broken = { ...validSlice({ version: 2 }), server: { id: "x" } };
    expect(parsePersistedSettings(broken)).toBeNull();
  });

  it("AC-Persist-5: v2 但 groupWatch 结构坏 (某项 watched 非 bool) → 公共字段仍回灌、groupWatch 省略、不弃整片", () => {
    const slice = {
      ...validSlice({ version: 2 }),
      groupWatch: { g1: { groupId: "g1", watched: "yes" } },
    };
    const parsed = parsePersistedSettings(slice);

    expect(parsed).not.toBeNull();
    // 公共连接配置完整回灌（与 groupWatch 解耦）。
    expect(parsed?.server.baseUrl).toBe("https://restored.example.com");
    expect(parsed?.autoStart).toBe(false);
    // groupWatch 坏 → 省略（merge 回落 {}），绝不因 groupWatch 坏弃整片。
    expect(parsed?.groupWatch).toBeUndefined();
  });

  it("AC-Persist-5 边界: v2 groupWatch 某项 probeKeyId 类型错 (number) → groupWatch 省略、公共字段仍回灌", () => {
    const slice = {
      ...validSlice({ version: 2 }),
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: 42 } },
    };
    const parsed = parsePersistedSettings(slice);
    expect(parsed).not.toBeNull();
    expect(parsed?.groupWatch).toBeUndefined();
    expect(parsed?.server.userId).toBe("user_restored");
  });

  it("version 0 (低于下限) → return null", () => {
    expect(parsePersistedSettings(v1Slice({ version: 0 }))).toBeNull();
  });
});

describe("settingsStore · groupWatch 落盘零明文兜底 (change 006 · TODO-P3 / AC-Persist-3)", () => {
  it("assertNoPlaintextSettings passes for a slice with groupWatch (probeKeyId is token id, no creds)", () => {
    expect(() => assertNoPlaintextSettings(validSlice({ groupWatch: validGroupWatch() }))).not.toThrow();
  });

  it("a groupWatch carrying a sk- plaintext sentinel is rejected by the existing哨兵 (纵深防御)", () => {
    // 即便 probeKeyId 误塞明文（违约），现有哨兵正则覆盖 groupWatch 子树序列化兜底、拒绝落盘。
    const leaky = validSlice({
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: "sk-deadbeefdeadbeef00" } },
    });
    expect(() => assertNoPlaintextSettings(leaky)).toThrow(/plaintext/);
  });

  it("end-to-end: persistSettings saves groupWatch subtree with zero plaintext sentinels", async () => {
    const store = createInMemorySettingsStore();
    const state = createMockDeployNewApiState();
    state.groupWatch = validGroupWatch();
    await persistSettings(store, state, baseUi);

    expect(store.saved?.groupWatch).toEqual(validGroupWatch());
    expect(JSON.stringify(store.saved?.groupWatch)).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
    // probeKeyId 是 token id 形态。
    expect(store.saved?.groupWatch?.g1.probeKeyId).toBe("t-abc123");
  });
});

describe("DeployToolStateService · v1→v2 持久化恢复集成 (change 006 · 反 bug 回归端到端)", () => {
  it("★ restoreFromStore on a v1 store slice keeps connection config and defaults groupWatch to {} (不弃整片)", async () => {
    // 端到端：内存 store 注入一个 v1 切片（无 groupWatch）→ restoreFromStore 必须保留连接配置、groupWatch={}。
    const settingsStore = createInMemorySettingsStore(v1Slice() as PersistedSettings);
    const service = createService({ settingsStore });

    const result = await service.restoreFromStore();
    const snapshot = service.getSnapshot();

    expect(result.restored).toBe(true);
    // ★ v1 老用户连接配置完整保留（修前会被整片清空走 mock 默认）。
    expect(snapshot.server.baseUrl).toBe("https://restored.example.com");
    expect(snapshot.server.userId).toBe("user_restored");
    expect(snapshot.watch.quotaThresholds).toEqual({ redUsd: 7, yellowUsd: 42 });
    expect(snapshot.clients.claude.configPath).toBe("/restored/claude.json");
    // groupWatch 回落默认 {}（v1 无该字段）。
    expect(snapshot.groupWatch).toEqual({});
  });

  it("restoreFromStore on a v2 store slice restores groupWatch", async () => {
    const settingsStore = createInMemorySettingsStore(
      validSlice({ version: 2, groupWatch: validGroupWatch() }),
    );
    const service = createService({ settingsStore });

    await service.restoreFromStore();
    const snapshot = service.getSnapshot();

    expect(snapshot.groupWatch).toEqual(validGroupWatch());
    expect(snapshot.server.baseUrl).toBe("https://restored.example.com");
  });

  it("a round-trip (toggleGroupWatch → persist → restore) recovers the groupWatch state", async () => {
    // 写一轮分组关注 → 落盘 → 用落盘值喂一个新 service 的 restore → groupWatch 完整恢复。
    const store = createInMemorySettingsStore();
    const writer = createService({ settingsStore: store });
    writer.toggleGroupWatch("openai-proxy", true);
    writer.setGroupProbeKey("openai-proxy"); // probeKeyId = key_codex_fast_01
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 新 service 用同一 store 的落盘值恢复。
    const reader = createService({ settingsStore: store });
    await reader.restoreFromStore();
    const restored = reader.getSnapshot().groupWatch["openai-proxy"];

    expect(restored.watched).toBe(true);
    expect(restored.probeKeyId).toBe("key_codex_fast_01");
  });
});
