import { describe, expect, it, vi } from "vitest";
import {
  EVENT_LOG_VERSION,
  createInMemoryEventLogStore,
  type PersistedEventLog,
} from "../lib/eventLogStore";
import { formatEventMessage, messages } from "../lib/i18n";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type {
  AccountBalanceSummary,
  EventLogEntry,
  ProbeResult,
  SpendReadout,
  ToolReadSnapshot,
  WatchConfig,
} from "../lib/models";
import {
  PERSISTED_SETTINGS_VERSION,
  createInMemorySettingsStore,
  type PersistedSettings,
} from "../lib/settingsStore";
import { resolveHomeConfigPaths } from "../lib/platformPaths";
import { DEFAULT_QUOTA_PER_UNIT } from "../lib/quota";
import {
  DeployToolStateService,
  applyLogRetention,
  type LoadReadSnapshotFn,
  type ProbeConnectivityFn,
  type ResolveProbeKeyFn,
  type StateServiceOptions,
} from "../lib/stateService";

// 防御性：模块图谱含 Tauri 桥，单测绝不触真实 invoke / OS keychain / 真实 store。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

const fixedNow = new Date("2026-06-12T12:00:00.000Z");
const DAY_MS = 86_400_000;

const paths = () =>
  resolveHomeConfigPaths({ platform: "linux", homeDir: "/home/ada", now: fixedNow });

const createService = (overrides: Partial<StateServiceOptions> = {}) =>
  new DeployToolStateService({
    initialState: createMockDeployNewApiState(),
    now: () => fixedNow,
    paths: paths(),
    ...overrides,
  });

/** 可推进时钟的 service 夹具（保留策略时间窗 / 跨天裁剪用）。 */
const createAdvancingService = (overrides: Partial<StateServiceOptions> = {}) => {
  let nowMs = fixedNow.getTime();
  const advance = (ms: number) => {
    nowMs += ms;
  };
  const service = createService({ now: () => new Date(nowMs), ...overrides });
  return { service, advance };
};

const logEntry = (overrides: Partial<EventLogEntry> = {}): EventLogEntry => ({
  id: "evt-seed-0",
  at: fixedNow.toISOString(),
  level: "info",
  messageKey: "events.monitorPaused",
  ...overrides,
});

const persistedLog = (events: EventLogEntry[]): PersistedEventLog => ({
  version: EVENT_LOG_VERSION,
  savedAt: fixedNow.toISOString(),
  events,
});

// ---------------------------------------------------------------------------
// AC-2 调度共享出口夹具（30s 自动刷新 + 自动分组探测各自产日志）。全替身、零真实端点/额度。
// ---------------------------------------------------------------------------

const fakeBalance = (): AccountBalanceSummary => ({
  currentGroup: "openai-proxy",
  usedQuota: 1_000,
  remainQuota: 2_000,
  requestCount: 1,
  unlimitedQuota: false,
  quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  usedUsd: 1,
  remainingUsd: 2,
});

const fakeSpend = (): SpendReadout => ({
  buckets: [],
  money: { availability: "no-data", windowQuota: null, windowQuotaUsd: null, source: "none" },
  token: { availability: "no-data" },
  quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
});

const fakeSnapshot = (): ToolReadSnapshot => ({
  server: { id: "local-deploy-newapi", baseUrl: "https://direct.deploy-api.com", userId: "user_1024" },
  balance: fakeBalance(),
  keys: [
    {
      id: "key_codex_fast_01",
      name: "codex-fast-01",
      maskedKey: "sk-...23da",
      groupId: "openai-proxy",
      usage: {
        usedTokens: 0,
        totalTokens: null,
        usedToday: 0,
        usedQuota: 0,
        remainQuota: null,
        unlimitedQuota: true,
        quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
      },
      modelLimits: ["gpt-4.1-mini"],
      health: {
        keyValidity: { dimension: "key-validity", tokenId: "key_codex_fast_01", status: "unknown", message: "" },
        groupRequest: {
          dimension: "group-real-request",
          tokenId: "key_codex_fast_01",
          groupId: "",
          status: "unknown",
          model: "",
          message: "",
        },
      },
    },
  ],
  spend: fakeSpend(),
  weekSpend: fakeSpend(),
  groups: [
    {
      id: "openai-proxy",
      label: "openai-proxy",
      routeHint: "",
      ratio: 1,
      modelFamilies: [],
      models: ["gpt-4.1-mini"],
      status: "unknown",
    },
  ],
  keysTruncated: false,
  fetchedAt: "2026-06-12T08:00:00.000Z",
});

const fakeProbeResult = (checkedAt: string): ProbeResult => ({
  groupId: "openai-proxy",
  probeKeyId: "key_codex_fast_01",
  attribution: "healthy",
  dim1: { valid: true, availableModels: ["gpt-4.1-mini"], status: 200, latencyMs: 12 },
  dim2: { connected: true, model: "gpt-4.1-mini", status: 200, latencyMs: 34 },
  checkedAt,
  latencyMs: 46,
  message: "分组连通正常（HTTP 200，34ms）。",
});

// ===========================================================================
// change 011-event-log-system · TODO-T1 — pushEvent 结构化契约（messageKey ∈ events.* / params 正确 /
// 无 message 字段）。i18n parity（zh 全量覆盖 events.*）由既有 i18n key-set 测试自动守门。
// ===========================================================================

describe("事件日志结构化契约 (change 011 · TODO-T1 / AC-1)", () => {
  it("pauseMonitor pushes a structured entry: messageKey only, NO rendered message field", () => {
    const service = createService();
    const after = service.pauseMonitor(true);

    expect(after.events[0].level).toBe("warn");
    expect(after.events[0].messageKey).toBe("events.monitorPaused");
    expect(after.events[0].params).toBeUndefined();
    // REMOVED 契约（决策 8）：条目不再携带 push 时渲染好的 message 串（双真源必漂移）。
    expect("message" in after.events[0]).toBe(false);
  });

  it("every intent-pushed entry carries an events.* key that EXISTS in the en catalog, with correct params", () => {
    const service = createService();
    const seededIds = new Set(service.getSnapshot().events.map((event) => event.id));

    service.toggleWatch("key_claude_prod_main", false); // events.keyWatchOff {name}
    service.switchGroup("key_claude_prod_main", "openai-proxy"); // events.groupSwitched {name}/{group}
    service.toggleGroupWatch("openai-proxy", true); // events.groupWatchOn {group}
    service.updateGroupWatchConfig("openai-proxy", { probeModel: "gpt-4.1-mini" }); // groupProbeConfigUpdated
    service.setGroupProbeKey("openai-proxy"); // groupProbeKeySet
    service.updateWatchConfig({ timeoutMs: 30_000 }); // watchSettingsUpdated
    service.updateServerProfile({ displayName: "renamed" }); // serverProfileUpdated
    service.updateClientConfigPath("codex", "/tmp/codex.toml"); // clientPathUpdated {client}
    service.applyToClient("claude", "key_claude_prod_main"); // applyPlanPrepared {name}/{client}
    service.pauseMonitor(false); // monitorResumed

    const pushed = service.getSnapshot().events.filter((event) => !seededIds.has(event.id));
    expect(pushed.length).toBe(10);
    for (const event of pushed) {
      expect(event.messageKey.startsWith("events."), event.messageKey).toBe(true);
      expect(event.messageKey in messages.en, `${event.messageKey} missing in en catalog`).toBe(true);
      expect("message" in event).toBe(false);
    }

    const byKey = new Map(pushed.map((event) => [event.messageKey, event]));
    expect(byKey.get("events.keyWatchOff")?.params).toEqual({ name: "claude-prod-main" });
    expect(byKey.get("events.keyWatchOff")?.tokenId).toBe("key_claude_prod_main");
    expect(byKey.get("events.groupSwitched")?.params).toEqual({
      name: "claude-prod-main",
      group: "openai-proxy",
    });
    expect(byKey.get("events.groupWatchOn")?.params).toEqual({ group: "openai-proxy" });
    expect(byKey.get("events.clientPathUpdated")?.params).toEqual({ client: "codex" });
    expect(byKey.get("events.applyPlanPrepared")?.params).toEqual({
      name: "claude-prod-main",
      client: "claude",
    });
  });

  it("applyToClient uses the restart-variant key when the plan requires a restart (codex)", () => {
    const service = createService();
    service.applyToClient("codex", "key_codex_fast_01");
    const entry = service.getSnapshot().events[0];
    expect(entry.messageKey).toBe("events.applyPlanPreparedRestart");
    expect(entry.params).toEqual({ name: "codex-fast-01", client: "codex" });
    expect(entry.level).toBe("warn");
  });
});

// ===========================================================================
// change 011 · TODO-T2 — 保留策略（maxEntries ∧ maxAgeDays 同时生效、先到先裁；可配生效；非法拒绝）。
// ===========================================================================

describe("事件日志保留策略 (change 011 · TODO-T2 / AC-3)", () => {
  const retentionWatch = (over: Partial<Pick<WatchConfig, "logMaxEntries" | "logMaxAgeDays">> = {}) => ({
    logMaxEntries: 1000,
    logMaxAgeDays: 7,
    ...over,
  });

  it("applyLogRetention trims beyond maxEntries (newest-first, oldest dropped)", () => {
    const events = Array.from({ length: 5 }, (_, i) =>
      logEntry({ id: `evt-${i}`, at: new Date(fixedNow.getTime() - i * 1000).toISOString() }),
    );
    const trimmed = applyLogRetention(events, retentionWatch({ logMaxEntries: 100 }), fixedNow);
    expect(trimmed).toHaveLength(5); // 未超限不裁。
    const capped = applyLogRetention(
      Array.from({ length: 150 }, (_, i) => logEntry({ id: `evt-${i}` })),
      retentionWatch({ logMaxEntries: 100 }),
      fixedNow,
    );
    expect(capped).toHaveLength(100);
    expect(capped[0].id).toBe("evt-0"); // 最新在前保留，裁掉的是尾部最旧。
    expect(capped.at(-1)?.id).toBe("evt-99");
  });

  it("applyLogRetention trims entries older than maxAgeDays (expired dropped, fresh kept)", () => {
    const fresh = logEntry({ id: "fresh", at: new Date(fixedNow.getTime() - 1 * DAY_MS).toISOString() });
    const stale = logEntry({ id: "stale", at: new Date(fixedNow.getTime() - 8 * DAY_MS).toISOString() });
    const trimmed = applyLogRetention([fresh, stale], retentionWatch(), fixedNow);
    expect(trimmed.map((event) => event.id)).toEqual(["fresh"]);
  });

  it("both limits apply at once — whichever hits first trims (先到先裁交集语义)", () => {
    const events = [
      ...Array.from({ length: 120 }, (_, i) =>
        logEntry({ id: `fresh-${i}`, at: new Date(fixedNow.getTime() - i * 1000).toISOString() }),
      ),
      logEntry({ id: "stale", at: new Date(fixedNow.getTime() - 10 * DAY_MS).toISOString() }),
    ];
    const trimmed = applyLogRetention(
      events,
      retentionWatch({ logMaxEntries: 100, logMaxAgeDays: 7 }),
      fixedNow,
    );
    // 过期条目先被时间窗裁掉，再按条数封顶 100。
    expect(trimmed).toHaveLength(100);
    expect(trimmed.some((event) => event.id === "stale")).toBe(false);
  });

  it("push path enforces the configured maxEntries (default 1000 → configurable 100)", () => {
    const service = createService();
    service.updateWatchConfig({ logMaxEntries: 100 });
    for (let i = 0; i < 120; i += 1) {
      service.pauseMonitor(i % 2 === 0);
    }
    const events = service.getSnapshot().events;
    expect(events).toHaveLength(100);
    // 最新一条在前（第 120 次 toggle：i=119 → pauseMonitor(false) → monitorResumed）。
    expect(events[0].messageKey).toBe("events.monitorResumed");
  });

  it("push path enforces maxAgeDays across time: entries older than the window are trimmed on the next push", () => {
    const { service, advance } = createAdvancingService();
    service.pauseMonitor(true); // t0 条目
    advance(8 * DAY_MS); // 越过默认 7 天窗
    service.pauseMonitor(false); // 新条目触发裁剪

    const events = service.getSnapshot().events;
    // mock 种子（2026-06-04）与 t0 条目全部过期，只剩本次 push。
    expect(events).toHaveLength(1);
    expect(events[0].messageKey).toBe("events.monitorResumed");
  });

  it("configured maxAgeDays takes effect (1 day window trims a 2-day-old entry)", () => {
    const { service, advance } = createAdvancingService();
    service.updateWatchConfig({ logMaxAgeDays: 1 });
    service.pauseMonitor(true);
    advance(2 * DAY_MS);
    service.pauseMonitor(false);
    const keys = service.getSnapshot().events.map((event) => event.messageKey);
    expect(keys).toEqual(["events.monitorResumed"]);
  });

  it("rejects out-of-bounds / non-integer retention values with distinguishable errors; state unpolluted", () => {
    const service = createService();
    const before = service.getSnapshot().watch;

    expect(() => service.updateWatchConfig({ logMaxEntries: 99 })).toThrow(/\[100, 10000\]/);
    expect(() => service.updateWatchConfig({ logMaxEntries: 10_001 })).toThrow(/\[100, 10000\]/);
    expect(() => service.updateWatchConfig({ logMaxEntries: 500.5 })).toThrow(/\[100, 10000\]/);
    expect(() => service.updateWatchConfig({ logMaxAgeDays: 0 })).toThrow(/\[1, 90\]/);
    expect(() => service.updateWatchConfig({ logMaxAgeDays: 91 })).toThrow(/\[1, 90\]/);

    const after = service.getSnapshot().watch;
    expect(after.logMaxEntries).toBe(before.logMaxEntries);
    expect(after.logMaxAgeDays).toBe(before.logMaxAgeDays);
  });

  it("defaults are 1000 entries / 7 days on both mock initial shapes", () => {
    const watch = createMockDeployNewApiState().watch;
    expect(watch.logMaxEntries).toBe(1000);
    expect(watch.logMaxAgeDays).toBe(7);
  });
});

// ===========================================================================
// change 011 · TODO-T3 — clearEventLog（审计条目 + 落盘）+ event-log round-trip + 容错 + fail-closed。
// ===========================================================================

describe("clearEventLog + 持久化编排 (change 011 · TODO-T3 / AC-4/AC-5)", () => {
  it("clearEventLog leaves exactly one events.logCleared audit entry, emits, and persists", async () => {
    const eventLogStore = createInMemoryEventLogStore();
    const service = createService({ eventLogStore });
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = service.clearEventLog();

    expect(after.events).toHaveLength(1);
    expect(after.events[0].messageKey).toBe("events.logCleared");
    expect(after.events[0].level).toBe("info");
    expect(broadcasts).toBe(1);

    await service.flushEventLog();
    expect(eventLogStore.saved?.events).toHaveLength(1);
    expect(eventLogStore.saved?.events[0].messageKey).toBe("events.logCleared");
  });

  it("every pushEvent write point persists fire-and-forget to event-log.json (push → flush → saved)", async () => {
    const eventLogStore = createInMemoryEventLogStore();
    const service = createService({ eventLogStore });
    service.pauseMonitor(true);
    await service.flushEventLog();

    expect(eventLogStore.saved).not.toBeNull();
    expect(eventLogStore.saved?.version).toBe(EVENT_LOG_VERSION);
    expect(eventLogStore.saved?.savedAt).toBe(fixedNow.toISOString());
    expect(eventLogStore.saved?.events[0].messageKey).toBe("events.monitorPaused");
  });

  it("AC-4 round-trip: pushed events survive a restart via restoreFromStore (field-equal incl. params)", async () => {
    const eventLogStore = createInMemoryEventLogStore();
    const serviceA = createService({ eventLogStore });
    serviceA.toggleGroupWatch("openai-proxy", true);
    serviceA.pauseMonitor(true);
    await serviceA.flushEventLog();
    const persisted = eventLogStore.saved;
    expect(persisted).not.toBeNull();

    // 重启：新 service、以上次落盘值 seed 的端口。
    const serviceB = createService({ eventLogStore: createInMemoryEventLogStore(persisted) });
    await serviceB.restoreFromStore();

    expect(serviceB.getSnapshot().events).toEqual(persisted?.events);
    expect(serviceB.getSnapshot().events[0].messageKey).toBe("events.monitorPaused");
    expect(
      serviceB.getSnapshot().events.some(
        (event) => event.messageKey === "events.groupWatchOn" && event.params?.group === "openai-proxy",
      ),
    ).toBe(true);
  });

  it("restore applies retention: expired persisted entries are trimmed on the way in", async () => {
    const stale = logEntry({ id: "stale", at: new Date(fixedNow.getTime() - 8 * DAY_MS).toISOString() });
    const fresh = logEntry({ id: "fresh", at: new Date(fixedNow.getTime() - 1 * DAY_MS).toISOString() });
    const service = createService({
      eventLogStore: createInMemoryEventLogStore(persistedLog([fresh, stale])),
    });
    await service.restoreFromStore();
    expect(service.getSnapshot().events.map((event) => event.id)).toEqual(["fresh"]);
  });

  it("a corrupt / missing / future-version event log restores to the in-memory default without touching settings restore", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      for (const seed of ["corrupted-garbage", { ...persistedLog([logEntry()]), version: EVENT_LOG_VERSION + 1 }]) {
        const service = createService({ eventLogStore: createInMemoryEventLogStore(seed) });
        const eventsBefore = service.getSnapshot().events;
        const result = await service.restoreFromStore();

        expect(result).toBeDefined(); // settings 恢复路径不被日志损坏连坐（首启默认即可）。
        expect(service.getSnapshot().events).toEqual(eventsBefore); // 空默认 → 保持现值、不崩、不伪造。
      }
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("AC-5 fail-closed: a poisoned entry aborts ONLY the event-log write; settings persistence is untouched", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const eventLogStore = createInMemoryEventLogStore();
      const settingsStore = createInMemorySettingsStore();
      const poisoned = createMockDeployNewApiState();
      // 防御纵深演练：正常路径产不出携带哨兵的 params——人为污染既有条目。
      poisoned.events = [logEntry({ params: { detail: "leak Bearer POISON-token" } })];
      const service = createService({ initialState: poisoned, eventLogStore, settingsStore });

      service.pauseMonitor(true); // push 触发整流落盘 → 断言抛 → 丢弃该次
      await service.flushEventLog();

      expect(eventLogStore.saved).toBeNull(); // fail-closed：该次绝不落盘
      expect(warnSpy).toHaveBeenCalled(); // 记日志、不抛给意图调用方

      // settings 队列不受影响（三文件、三队列、三断言解耦）。
      service.updateServerProfile({ displayName: "still-works" });
      await service.flushSettings();
      expect(settingsStore.saved?.server.displayName).toBe("still-works");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("a permanently failing event-log save never blocks intents or settings persistence", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const settingsStore = createInMemorySettingsStore();
      const service = createService({
        settingsStore,
        eventLogStore: {
          load: async () => null,
          save: async () => {
            throw new Error("disk full");
          },
        },
      });

      const after = service.pauseMonitor(true); // intent 正常完成
      expect(after.watch.paused).toBe(true);
      await expect(service.flushEventLog()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();

      await service.flushSettings();
      expect(settingsStore.saved?.paused).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("zero plaintext in the persisted log for real intent flows (sentinel sweep)", async () => {
    const eventLogStore = createInMemoryEventLogStore();
    const service = createService({ eventLogStore });
    service.toggleWatch("key_claude_prod_main", true);
    service.applyToClient("codex", "key_codex_fast_01");
    await service.flushEventLog();

    const serialized = JSON.stringify(eventLogStore.saved);
    expect(serialized).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
  });
});

// ===========================================================================
// change 011 · AC-2 — 自动操作日志降噪：30s 成功读快照只更新新鲜度，真实探测仍入日志。
// ===========================================================================

describe("调度自动操作日志 (change 011 · AC-2 共享出口)", () => {
  it("runSchedulerCycle due ticks keep successful auto refresh quiet but still log auto probe results", async () => {
    let nowMs = new Date("2026-06-12T08:00:00.000Z").getTime();
    const advance = (ms: number) => {
      nowMs += ms;
    };
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => fakeSnapshot());
    const probeConnectivity = vi.fn<ProbeConnectivityFn>(async () =>
      fakeProbeResult(new Date(nowMs).toISOString()),
    );
    const service = new DeployToolStateService({
      initialState: createMockDeployNewApiState(),
      now: () => new Date(nowMs),
      paths: paths(),
      loadReadSnapshot,
      resolveSecret: vi.fn(async () => "RESOLVED-SECRET"),
      resolveProbeKey: vi.fn<ResolveProbeKeyFn>(async () => "PROBE-PLAINTEXT-transit-only"),
      createProbeClient: vi.fn(() => ({
        testKeyValidity: vi.fn(),
        testGroupConnectivity: vi.fn(),
      })),
      probeConnectivity,
    });
    service.toggleGroupWatch("openai-proxy", true);

    await service.runSchedulerCycle(); // 首轮基线（零自动请求）
    advance(60_001); // 同轮越过 30s 刷新 + 60s 探测两个节奏
    await service.runSchedulerCycle();

    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    const keys = service.getSnapshot().events.map((event) => event.messageKey);
    // 自动额度刷新是高频心跳：成功时只更新 lastRefreshedAt，不进入人读日志流。
    expect(keys).not.toContain("events.snapshotLoaded");
    expect(service.getSnapshot().lastRefreshedAt).toBe(new Date(nowMs).toISOString());
    // 自动分组探测日志（writeGroupConnectivityResult 共享写出口），params 归因正确。
    const probeEvent = service.getSnapshot().events.find(
      (event) => event.messageKey === "events.groupRequestResult",
    );
    expect(probeEvent?.params).toMatchObject({ status: "ok" });
  });
});

// ===========================================================================
// eo-test 补测 — AC 缺口加固（语言跟随桥接 / 保留边界钉死 / 配置持久化端到端 / 不连坐强化）。
// ===========================================================================

/** 一个合法（无明文）的持久化设置切片夹具——accessTokenRef 是 secure: 指针，绝非裸 token。 */
const settingsSlice = (overrides: Partial<PersistedSettings> = {}): PersistedSettings => ({
  version: PERSISTED_SETTINGS_VERSION,
  server: {
    id: "local-deploy-newapi",
    displayName: "restored-deploy-api",
    baseUrl: "https://restored.example.com",
    userId: "user_restored",
    accessTokenRef: "secure:deploy-newapi/access-token",
  },
  theme: "dark",
  language: "en",
  quotaThresholds: { redUsd: 7, yellowUsd: 42 },
  clientPaths: { claude: "/restored/claude.json", codex: "/restored/codex.toml" },
  autoStart: false,
  ...overrides,
});

describe("eo-test 补测 · AC-1 后半句 — 历史条目随语言切换整体跟随（service 条目 ↔ 渲染期桥接）", () => {
  it("the SAME service-pushed entry renders per-locale at display time — nothing baked at push", () => {
    const service = createService();
    service.toggleGroupWatch("openai-proxy", true);
    const entry = service.getSnapshot().events[0];

    // 同一条历史条目（同一对象，未重新 push）按两种语言渲染出两种成句文案 → 切语言历史整体跟随。
    const en = formatEventMessage("en", entry.messageKey, entry.params);
    const zh = formatEventMessage("zh", entry.messageKey, entry.params);
    expect(en).toBe("Group openai-proxy watch enabled.");
    expect(zh).toBe("分组 openai-proxy 已关注。");
    expect(en).not.toBe(zh);
  });
});

describe("eo-test 补测 · AC-3 — 保留策略边界钉死 (applyLogRetention)", () => {
  const watch = { logMaxEntries: 1000, logMaxAgeDays: 7 };

  it("keeps an entry EXACTLY at the age cutoff and a list EXACTLY at maxEntries (无 off-by-one)", () => {
    // at == now - 7d 整：恰在窗沿的条目保留（裁的是「早于」cutoff 的）。
    const atCutoff = logEntry({
      id: "at-cutoff",
      at: new Date(fixedNow.getTime() - 7 * DAY_MS).toISOString(),
    });
    expect(applyLogRetention([atCutoff], watch, fixedNow).map((event) => event.id)).toEqual([
      "at-cutoff",
    ]);

    // 恰好 == maxEntries：一条不裁。
    const exactly = Array.from({ length: 100 }, (_, i) => logEntry({ id: `evt-${i}` }));
    expect(applyLogRetention(exactly, { ...watch, logMaxEntries: 100 }, fixedNow)).toHaveLength(100);
  });

  it("tolerates an unparseable timestamp (entry kept, no crash) — 坏元数据不毁日志", () => {
    const bad = logEntry({ id: "bad-ts", at: "not-a-date" });
    expect(applyLogRetention([bad], watch, fixedNow).map((event) => event.id)).toEqual(["bad-ts"]);
  });
});

describe("eo-test 补测 · AC-3 — 保留配置「可配且持久化」端到端 (settings v4 round-trip)", () => {
  it("updateWatchConfig → flushSettings persists logMaxEntries/logMaxAgeDays; a restarted service restores them", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const settingsStore = createInMemorySettingsStore();
      const serviceA = createService({ settingsStore, eventLogStore: createInMemoryEventLogStore() });
      serviceA.updateWatchConfig({ logMaxEntries: 5000, logMaxAgeDays: 30 });
      await serviceA.flushSettings();

      // 落盘切片真携带（extract 接线，而非仅纯函数可行）。
      expect(settingsStore.saved?.logMaxEntries).toBe(5000);
      expect(settingsStore.saved?.logMaxAgeDays).toBe(30);

      // 重启：以上次落盘切片 seed 的新 service，恢复后 watch 反映配置值（merge 接线）。
      const serviceB = createService({
        settingsStore: createInMemorySettingsStore(settingsStore.saved),
        eventLogStore: createInMemoryEventLogStore(),
      });
      await serviceB.restoreFromStore();
      expect(serviceB.getSnapshot().watch.logMaxEntries).toBe(5000);
      expect(serviceB.getSnapshot().watch.logMaxAgeDays).toBe(30);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("RESTORED retention config governs restored events (settings 先恢复、日志后裁——顺序契约)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      // 持久化设置把窗收紧到 1 天；持久化日志带一条 12h 前（窗内）+ 一条 3 天前的条目。
      // 3 天前的条目在默认窗（7 天）下会存活——只有「先恢复设置、再按恢复值裁日志」才会裁掉它。
      const fresh = logEntry({
        id: "fresh",
        at: new Date(fixedNow.getTime() - 12 * 3_600_000).toISOString(),
      });
      const stale3d = logEntry({
        id: "stale-3d",
        at: new Date(fixedNow.getTime() - 3 * DAY_MS).toISOString(),
      });
      const service = createService({
        settingsStore: createInMemorySettingsStore(settingsSlice({ logMaxAgeDays: 1 })),
        eventLogStore: createInMemoryEventLogStore(persistedLog([fresh, stale3d])),
      });
      await service.restoreFromStore();

      expect(service.getSnapshot().watch.logMaxAgeDays).toBe(1);
      expect(service.getSnapshot().events.map((event) => event.id)).toEqual(["fresh"]);
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe("eo-test 补测 · AC-5 — 不连坐强化（损坏日志不阻断真实 settings 恢复）", () => {
  it("a corrupt event-log.json does NOT block restoring REAL persisted settings (反向连坐为零)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const service = createService({
        settingsStore: createInMemorySettingsStore(settingsSlice()),
        eventLogStore: createInMemoryEventLogStore("corrupted-garbage"),
      });
      const eventsBefore = service.getSnapshot().events;
      const result = await service.restoreFromStore();

      // settings 真恢复成功（不是仅「没崩」）：恢复值进入 state。
      expect(result.restored).toBe(true);
      expect(service.getSnapshot().server.baseUrl).toBe("https://restored.example.com");
      expect(service.getSnapshot().server.userId).toBe("user_restored");
      // 日志走空默认 → 运行态既有条目保持原样（不清掉、不伪造）。
      expect(service.getSnapshot().events).toEqual(eventsBefore);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});
