import { describe, expect, it, vi } from "vitest";
import { DeployNewApiClientError } from "../lib/deployNewApiClient";
import { createEmptyDeployNewApiState, createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type {
  AccountBalanceSummary,
  GroupSnapshot,
  GroupWatchConfig,
  ProbeDim1Result,
  ProbeDim2Result,
  ProbeResult,
  RatioSample,
  ReadKeySnapshot,
  SpendReadout,
  TokenHealth,
  ToolReadSnapshot,
} from "../lib/models";
import { buildRatioChangeEvent, detectRatioChange, type ProbeClientHandle } from "../lib/groupMonitor";
import { formatEventMessage } from "../lib/i18n";
import {
  RUNTIME_CACHE_VERSION,
  createInMemoryRuntimeCacheStore,
  type PersistedRuntimeCache,
  type RuntimeCachePort,
} from "../lib/runtimeCache";
import {
  PERSISTED_SETTINGS_VERSION,
  createInMemorySettingsStore,
  type PersistedSettings,
  type SettingsStorePort,
} from "../lib/settingsStore";
import { resolveHomeConfigPaths } from "../lib/platformPaths";
import { DEFAULT_QUOTA_PER_UNIT } from "../lib/quota";
import {
  DeployToolStateService,
  todayWindowSeconds,
  weekWindowSeconds,
  type CreateProbeClientFn,
  type LoadReadSnapshotFn,
  type ProbeConnectivityFn,
  type ResolveProbeKeyFn,
  type StateServiceOptions,
} from "../lib/stateService";
import type { SecretResolver } from "../lib/configAdapters";

const fixedNow = new Date("2026-06-04T12:00:00.000Z");

const createService = (overrides: Partial<StateServiceOptions> = {}) =>
  new DeployToolStateService({
    initialState: createMockDeployNewApiState(),
    now: () => fixedNow,
    paths: resolveHomeConfigPaths({
      platform: "linux",
      homeDir: "/home/ada",
      now: fixedNow,
    }),
    ...overrides,
  });

// ---------------------------------------------------------------------------
// 真实读快照接线测试夹具（change 001 · TODO-G2）。注入 fake loadToolReadSnapshot + fake resolver，
// 不触真实后端 / 不触真实 invoke（AC-L1）。
// ---------------------------------------------------------------------------

/** fake resolver 返回的「明文」哨兵——零泄露断言据此扫快照/事件/错误，确认 app-state 永不接触明文。 */
const FAKE_PLAINTEXT_TOKEN = "PLAINTEXT-SENTINEL-must-never-leak-1234567890";
/** fake 完整明文 Key 哨兵——映射器/快照绝不含完整 Key（只 masked）。 */
const FAKE_FULL_KEY = "sk-FULLKEY-must-never-leak-abcdefghijklmnopqrstuvwxyz";

const fakeResolver: SecretResolver = vi.fn(async () => FAKE_PLAINTEXT_TOKEN);

const fakeBalance = (overrides: Partial<AccountBalanceSummary> = {}): AccountBalanceSummary => ({
  currentGroup: "claude-prod",
  usedQuota: 50_000_000,
  remainQuota: 30_000_000,
  requestCount: 4_242,
  unlimitedQuota: false,
  quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  usedUsd: 100,
  remainingUsd: 60,
  ...overrides,
});

const fakeReadKey = (id: string, overrides: Partial<ReadKeySnapshot> = {}): ReadKeySnapshot => ({
  id,
  name: `live-${id}`,
  maskedKey: "sk-...beef",
  groupId: "claude-prod",
  usage: {
    usedTokens: 12_000_000,
    totalTokens: 100_000_000,
    usedToday: 0,
    usedQuota: 6_000_000,
    remainQuota: 94_000_000,
    unlimitedQuota: false,
    quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  },
  modelLimits: ["claude-sonnet"],
  health: {
    keyValidity: {
      dimension: "key-validity",
      tokenId: id,
      status: "unknown",
      message: "not probed",
    },
    groupRequest: {
      dimension: "group-real-request",
      tokenId: id,
      groupId: "",
      status: "unknown",
      model: "",
      message: "not probed",
    },
  },
  ...overrides,
});

/** fake 真实分组（change 003-wire-real-groups · 注入读快照的真实 GroupSnapshot；与 mock 5 条占位形态区分）。 */
const fakeGroup = (id: string, overrides: Partial<GroupSnapshot> = {}): GroupSnapshot => ({
  id,
  label: id,
  routeHint: "",
  ratio: 1.5,
  modelFamilies: [],
  models: [],
  status: "unknown",
  desc: `live-${id}`,
  ...overrides,
});

const fakeSpend = (overrides: Partial<SpendReadout> = {}): SpendReadout => ({
  buckets: [
    { timestamp: 1_700_000_000, quota: 2_000_000, quotaUsd: 4, tokenUsed: 123_456, count: 12 },
  ],
  money: {
    availability: "available",
    windowQuota: 2_000_000,
    windowQuotaUsd: 4,
    source: "log-stat",
  },
  token: { availability: "available" },
  quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  ...overrides,
});

const fakeSnapshot = (overrides: Partial<ToolReadSnapshot> = {}): ToolReadSnapshot => ({
  server: { id: "local-deploy-newapi", baseUrl: "https://direct.deploy-api.com", userId: "user_1024" },
  balance: fakeBalance(),
  keys: [fakeReadKey("key_claude_prod_main"), fakeReadKey("key_live_extra")],
  spend: fakeSpend(),
  weekSpend: fakeSpend(),
  // change 003-wire-real-groups · TODO-G0：上游 004 把 ToolReadSnapshot.groups 设为必填后认领的夹具修复
  // （缺省空数组；带真实分组的用例经 overrides 注入 fakeGroup）。
  groups: [],
  keysTruncated: false,
  fetchedAt: "2026-06-04T11:59:00.000Z",
  ...overrides,
});

/** 注入一个解析为固定快照的 fake 加载器 + fake resolver 的 service。 */
const createWiredService = (
  snapshot: ToolReadSnapshot = fakeSnapshot(),
  overrides: Partial<StateServiceOptions> = {},
) => {
  const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => snapshot);
  const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver, ...overrides });
  return { service, loadReadSnapshot };
};

/** 把任意值序列化以做「明文不在其中」断言（含嵌套 events/error）。 */
const serialize = (value: unknown) => JSON.stringify(value);

// ---------------------------------------------------------------------------
// change 004-wire-real-probe 探测接线夹具（TODO-S2/S3/S4/G1/G2）。
// 注入 fake 现取句柄（返回固定明文 / 空串 / 抛错）+ fake 探测原语（返回固定 ProbeResult）+ fake 句柄工厂，
// 不打真实后端 / 零真实耗额度（AC-1/AC-6）。零泄露断言据 PROBE_PLAINTEXT 哨兵扫 state/probeResults/events。
// ---------------------------------------------------------------------------

/** fake 现取返回的被测 key 明文哨兵——零泄露断言据此扫 state/probeResults/events，确认明文仅 transit。 */
const PROBE_PLAINTEXT = "sk-PROBE-PLAINTEXT-must-never-leak-zzz999";

const fakeDim1 = (over: Partial<ProbeDim1Result> = {}): ProbeDim1Result => ({
  valid: true,
  availableModels: ["gpt-4.1-mini"],
  status: 200,
  latencyMs: 12,
  ...over,
});

const fakeDim2 = (over: Partial<ProbeDim2Result> = {}): ProbeDim2Result => ({
  connected: true,
  model: "gpt-4.1-mini",
  status: 200,
  latencyMs: 34,
  ...over,
});

const fakeProbeResult = (over: Partial<ProbeResult> = {}): ProbeResult => ({
  groupId: "openai-proxy",
  probeKeyId: "key_codex_fast_01",
  attribution: "healthy",
  dim1: fakeDim1(),
  dim2: fakeDim2(),
  checkedAt: fixedNow.toISOString(),
  latencyMs: 46,
  message: "分组连通正常（HTTP 200，34ms）。",
  ...over,
});

/** fake dim1/dim2 传输句柄（vi.fn 计数；探测原语注入后断言「短路时未发 relay」）。 */
const makeFakeProbeClient = (): ProbeClientHandle & {
  testKeyValidity: ReturnType<typeof vi.fn>;
  testGroupConnectivity: ReturnType<typeof vi.fn>;
} => ({
  testKeyValidity: vi.fn(async () => fakeDim1()),
  testGroupConnectivity: vi.fn(async () => ({
    connected: true,
    status: 200,
    latencyMs: 34,
    model: "gpt-4.1-mini",
    route: "/v1/chat/completions",
  })),
});

/**
 * 注入 fake 探测三件套（现取句柄 + 句柄工厂 + 探测原语）的 service。
 * - `result`：fake 探测原语返回的固定 ProbeResult（缺省 healthy）。
 * - `revealPlaintext`：fake 现取返回的明文（缺省 PROBE_PLAINTEXT；传 "" 模拟无探针 key；传 Error 模拟 reveal 失败）。
 * 暴露各 spy 供断言（被调 tokenId / 探测入参 / dim1·dim2 计数）。
 */
const createProbeWiredService = (opts: {
  result?: ProbeResult;
  revealPlaintext?: string | Error;
  overrides?: Partial<StateServiceOptions>;
} = {}) => {
  const result = opts.result ?? fakeProbeResult();
  const reveal = opts.revealPlaintext ?? PROBE_PLAINTEXT;
  const resolveProbeKey = vi.fn<ResolveProbeKeyFn>(async () => {
    if (reveal instanceof Error) throw reveal;
    return reveal;
  });
  const probeClient = makeFakeProbeClient();
  const createProbeClient = vi.fn<CreateProbeClientFn>(() => probeClient);
  const probeConnectivity = vi.fn<ProbeConnectivityFn>(async () => result);
  const service = createService({
    resolveSecret: fakeResolver,
    resolveProbeKey,
    createProbeClient,
    probeConnectivity,
    ...opts.overrides,
  });
  return { service, resolveProbeKey, createProbeClient, probeConnectivity, probeClient };
};

describe("DeployToolStateService", () => {
  it("exposes mock deploy-newapi keys with split health dimensions", () => {
    const snapshot = createService().getSnapshot();
    const key = snapshot.keys.find((item) => item.id === "key_codex_fast_01");

    expect(snapshot.groups.map((group) => group.id)).toContain("openai-proxy");
    expect(key?.health.keyValidity.dimension).toBe("key-validity");
    expect(key?.health.keyValidity.status).toBe("valid");
    expect(key?.health.groupRequest.dimension).toBe("group-real-request");
    expect(key?.health.groupRequest.status).toBe("timeout");
  });

  // characterize（change §7 数据源切换）：refresh() 由「mock 自增」改为「重新加载真实读快照」。
  // 关注成员（watch.enabledTokenIds）不被读刷新冲掉；时间戳走注入 now()。
  it("refresh() reloads the live read snapshot without changing watch membership", async () => {
    const { service, loadReadSnapshot } = createWiredService();
    const before = service.getSnapshot();
    const after = await service.refresh();

    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
    expect(after.dataSource).toBe("live");
    expect(after.lastRefreshedAt).toBe(fixedNow.toISOString());
    expect(after.watch.enabledTokenIds).toEqual(before.watch.enabledTokenIds);
  });

  it("toggles watched keys and keeps WatchConfig in sync", () => {
    const service = createService();
    const after = service.toggleWatch("key_research_limit", true);

    expect(after.keys.find((key) => key.id === "key_research_limit")?.watched).toBe(true);
    expect(after.watch.enabledTokenIds).toContain("key_research_limit");

    const removed = service.toggleWatch("key_research_limit", false);
    expect(removed.keys.find((key) => key.id === "key_research_limit")?.watched).toBe(false);
    expect(removed.watch.enabledTokenIds).not.toContain("key_research_limit");
  });

  it("switches token group and marks only real request health as pending", () => {
    const service = createService();
    const before = service.getSnapshot().keys.find((key) => key.id === "key_codex_fast_01");
    const after = service.switchGroup("key_codex_fast_01", "research");
    const key = after.keys.find((item) => item.id === "key_codex_fast_01");

    expect(key?.groupId).toBe("research");
    expect(key?.health.keyValidity).toEqual(before?.health.keyValidity);
    expect(key?.health.groupRequest.groupId).toBe("research");
    expect(key?.health.groupRequest.status).toBe("unknown");
  });

  // change 004：两 intent 由 mock 改真探针后仍守「只回填自身维度、不冲掉另一维」正交契约（async）。
  it("tests key validity (real probe) without overwriting current group request health", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ dim1: fakeDim1({ valid: true }) }),
    });
    const before = service.getSnapshot().keys.find((key) => key.id === "key_codex_fast_01");
    const after = await service.testKeyValidity("key_codex_fast_01");
    const key = after.keys.find((item) => item.id === "key_codex_fast_01");

    expect(key?.health.keyValidity.status).toBe("valid");
    expect(key?.health.keyValidity.checkedAt).toBe(fixedNow.toISOString());
    // groupRequest 维度未被本 intent 改写（仍是 mock 初值）。
    expect(key?.health.groupRequest).toEqual(before?.health.groupRequest);
  });

  it("tests group connectivity (real probe) without overwriting key validity health", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ dim2: fakeDim2({ connected: false, errorKind: "timeout", status: 504 }) }),
    });
    const before = service.getSnapshot().keys.find((key) => key.id === "key_codex_fast_01");
    const after = await service.testGroupConnectivity("key_codex_fast_01");
    const key = after.keys.find((item) => item.id === "key_codex_fast_01");

    expect(key?.health.groupRequest.status).toBe("timeout");
    expect(key?.health.groupRequest.checkedAt).toBe(fixedNow.toISOString());
    // keyValidity 维度未被本 intent 改写（仍是 mock 初值）。
    expect(key?.health.keyValidity).toEqual(before?.health.keyValidity);
  });

  it("prepares a Claude Code apply plan with backup first and only deploy-newapi env fields", () => {
    const service = createService();
    const plan = service.applyToClient("claude", "key_claude_prod_main");

    expect(plan.operations[0]).toMatchObject({
      type: "backup",
      sourcePath: "/home/ada/.claude/settings.json",
    });
    expect(plan.operations[1]).toMatchObject({
      type: "merge-json",
      targetPath: "/home/ada/.claude/settings.json",
      preserveUnknownFields: true,
      patch: {
        env: {
          ANTHROPIC_BASE_URL: "https://direct.deploy-api.com",
          ANTHROPIC_AUTH_TOKEN: "secure:key/claude-prod-main",
        },
      },
    });
    expect(plan.restartRequired).toBe(false);
  });

  it("prepares a Codex provider plan without touching official auth cache", () => {
    const service = createService();
    const plan = service.applyToClient("codex", "key_codex_fast_01");

    expect(plan.operations[0]).toMatchObject({
      type: "backup",
      sourcePath: "/home/ada/.codex/config.toml",
    });
    expect(plan.protectedPaths).toContain("/home/ada/.codex/auth.json");
    expect(plan.operations).toContainEqual({
      type: "write-tool-secret",
      targetPath: "/home/ada/.deploy-newapi-tool/codex/deploy-api.env",
      key: "DEPLOY_API_API_KEY",
      secretRef: "secure:key/codex-fast-01",
    });
    expect(plan.operations[2]).toMatchObject({
      type: "merge-toml",
      targetPath: "/home/ada/.codex/config.toml",
      providerName: "deploy-api",
      preserveUnknownFields: true,
      patch: {
        model_providers: {
          "deploy-api": {
            base_url: "https://direct.deploy-api.com/v1",
            api_key_env_var: "DEPLOY_API_API_KEY",
          },
        },
      },
    });
    expect(plan.restartRequired).toBe(true);
  });

  it("uses editable local client config paths in apply plans", () => {
    const service = createService();
    service.updateClientConfigPath("claude", "/tmp/claude/settings.json");
    service.updateClientConfigPath("codex", "/tmp/codex/config.toml");

    expect(service.getSnapshot().clients.claude.configPath).toBe("/tmp/claude/settings.json");
    expect(service.getSnapshot().clients.codex.configPath).toBe("/tmp/codex/config.toml");
    expect(service.applyToClient("claude", "key_claude_prod_main").configPath).toBe(
      "/tmp/claude/settings.json",
    );
    expect(service.applyToClient("codex", "key_codex_fast_01").configPath).toBe(
      "/tmp/codex/config.toml",
    );
  });

  it("pauses monitoring and validates the global probe interval (010 节奏简化)", () => {
    const service = createService();

    expect(service.pauseMonitor(true).watch.paused).toBe(true);
    expect(service.pauseMonitor(false).watch.paused).toBe(false);
    expect(service.updateWatchConfig({ probeIntervalMs: 120_000 }).watch.probeIntervalMs).toBe(120_000);
    expect(() => service.updateWatchConfig({ probeIntervalMs: 1_000 })).toThrow(/>= 15000ms/);
  });

  it("calculates overview summary metrics", () => {
    const summary = createService().getSummary();

    expect(summary.totalKeys).toBe(5);
    expect(summary.watchedKeys).toBe(3);
    expect(summary.availableKeys).toBe(4);
    expect(summary.usedQuotaUsd).toBe(201);
    expect(summary.totalQuotaUsd).toBe(390);
    expect(summary.remainingUsd).toBe(189);
    // 连通汇总收口为分组单位（2026-06-12）：mock groupWatch 为空 → 0 关注分组、全桶 0（不再按 per-key 计）。
    expect(summary.watchedGroups).toBe(0);
    expect(summary.connectivity).toEqual({ ok: 0, warn: 0, fail: 0, unknown: 0 });
  });

  it("buckets connectivity by watched-group probe attribution (2026-06-12 收口)", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ groupId: "openai-proxy", attribution: "healthy" }),
    });
    service.toggleGroupWatch("openai-proxy", true); // 已关注 + 已探测 → ok 桶
    service.toggleGroupWatch("claude-prod", true); // 已关注 + 未探测 → unknown 桶
    await service.testGroupProbe("openai-proxy");

    const summary = service.getSummary();
    expect(summary.watchedGroups).toBe(2);
    expect(summary.connectivity).toEqual({ ok: 1, warn: 0, fail: 0, unknown: 1 });
  });

  it("★幽灵关注排除 (fix 2026-06-12): groupWatch 残留已消失分组 → 不计连通分母、配置保留不剪", () => {
    // 复现真机：「只关注 4 个分组却显示 x/6」——groupWatch 持久化里残留 mock 时代 / 服务端已删分组的
    // watched 条目，分组页不可见却被计入分母与探测目标。派生与当前 state.groups 求交集后排除。
    const service = createService();
    service.toggleGroupWatch("openai-proxy", true); // 真实存在（mock 分组目录含）
    service.toggleGroupWatch("ghost-legacy-group", true); // 幽灵：不在 state.groups

    const summary = service.getSummary();
    expect(summary.watchedGroups).toBe(1); // 分母只数存在的组
    expect(service.watchedGroupIds()).toEqual(["openai-proxy"]);
    // 配置保留不剪：分组若回归（重新出现在目录）即自动恢复关注。
    expect(service.getSnapshot().groupWatch["ghost-legacy-group"].watched).toBe(true);
  });
});

// ===========================================================================
// change 001-bootstrap-wire-read-snapshot — 真实读快照接线（TODO-S1…S4 / C1 / G1）。
// 全用注入替身（fake loadToolReadSnapshot + fake resolver），不触真实后端 / 不触真实 invoke（AC-L1）。
// ===========================================================================

describe("DeployToolStateService · 今日窗口推导 (TODO-G1)", () => {
  it("derives a deterministic today window {start,end} in Unix seconds from injected now()", () => {
    // 注入固定本地时刻，断言 start=当天本地 00:00 秒、end=now 秒、start<=end（change AC-6 / G1 验收）。
    const now = new Date(2026, 5, 4, 12, 0, 0, 0); // 本地 2026-06-04 12:00:00
    const window = todayWindowSeconds(now);
    const localMidnight = new Date(2026, 5, 4, 0, 0, 0, 0);

    expect(window.start).toBe(Math.floor(localMidnight.getTime() / 1000));
    expect(window.end).toBe(Math.floor(now.getTime() / 1000));
    expect(window.start).toBeLessThanOrEqual(window.end);
  });

  it("keeps start<=end at the day boundary (now == local midnight)", () => {
    const midnight = new Date(2026, 5, 4, 0, 0, 0, 0);
    const window = todayWindowSeconds(midnight);
    expect(window.start).toBe(window.end);
    expect(window.start).toBeLessThanOrEqual(window.end);
  });

  it("derives the current week window from local Monday midnight", () => {
    const now = new Date(2026, 5, 4, 12, 0, 0, 0);
    const window = weekWindowSeconds(now);
    const localMonday = new Date(2026, 5, 1, 0, 0, 0, 0);

    expect(window.start).toBe(Math.floor(localMonday.getTime() / 1000));
    expect(window.end).toBe(Math.floor(now.getTime() / 1000));
    expect(window.start).toBeLessThanOrEqual(window.end);
  });
});

describe("DeployToolStateService · 加载真实读快照 (TODO-S1/S2/S3)", () => {
  it("injects loadReadSnapshot + resolveSecret and actually calls the injected handlers (TODO-S1)", async () => {
    const { service, loadReadSnapshot } = createWiredService();
    await service.loadFromServer();

    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
    const input = loadReadSnapshot.mock.calls[0][0];
    // app-state 注入 resolver + accessTokenRef（不解析明文），并传今日窗口。
    expect(input.resolveSecret).toBe(fakeResolver);
    expect(input.server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    expect(input.window).toEqual(todayWindowSeconds(fixedNow));
    expect(input.weekWindow).toEqual(weekWindowSeconds(fixedNow));
  });

  it("defaults to the real implementation when no handler is injected (TODO-S1)", () => {
    // 不注入 loadReadSnapshot/resolveSecret 时仍可构造（默认指真实实现）；不调用即不触网络。
    expect(() => createService()).not.toThrow();
  });

  it("rebacks balance / keys / spend from the live snapshot, bypassing mock (TODO-S2)", async () => {
    const { service } = createWiredService();
    const after = await service.loadFromServer();

    expect(after.dataSource).toBe("live");
    expect(after.loadState).toBe("success");
    // keys 来自读快照（非 mock 的 5 把）。
    expect(after.keys.map((key) => key.id)).toEqual(["key_claude_prod_main", "key_live_extra"]);
    // balance / spend 已回灌。
    expect(after.balance?.usedUsd).toBe(100);
    expect(after.spend?.money.windowQuotaUsd).toBe(4);
    expect(after.weekSpend?.money.windowQuotaUsd).toBe(4);
    expect(after.lastRefreshedAt).toBe(fixedNow.toISOString());
    expect(after.server.lastVerifiedAt).toBe(fixedNow.toISOString());
  });

  it("maps ReadKeySnapshot → KeySnapshot filling watched:false / placeholder secretRef and passing through two-dim unknown health (TODO-S2)", async () => {
    const { service } = createWiredService();
    const after = await service.loadFromServer();
    const key = after.keys.find((item) => item.id === "key_live_extra");

    // 读路径无 watched/secretRef → 补默认（不伪造完整 Key 引用）。
    expect(key?.watched).toBe(false);
    expect(key?.secretRef).toBe("");
    // health 两维透传 unknown（探针属 003）。
    expect(key?.health.keyValidity.status).toBe("unknown");
    expect(key?.health.groupRequest.status).toBe("unknown");
  });

  it("preserves existing per-id watched flag across a live refresh (change §8/§9 merge口径)", async () => {
    // mock 初值里 key_claude_prod_main.watched=true；读刷新后应保留该关注态、新 key 默认 false。
    const { service } = createWiredService();
    const after = await service.loadFromServer();

    expect(after.keys.find((k) => k.id === "key_claude_prod_main")?.watched).toBe(true);
    expect(after.keys.find((k) => k.id === "key_live_extra")?.watched).toBe(false);
  });

  it("returns a new immutable snapshot and broadcasts each transition on success (AC-1)", async () => {
    const { service } = createWiredService();
    const before = service.getSnapshot();
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = await service.loadFromServer();

    // 原快照未被突变（引用不同 + 原 keys 不变 + 原 dataSource 未被改写）。
    expect(after).not.toBe(before);
    expect(before.dataSource).toBeUndefined();
    expect(before.keys.map((k) => k.id)).toContain("key_codex_fast_01");
    // 两次状态迁移（进入 loading + 成功回灌），各广播一次。
    expect(broadcasts).toBe(2);
  });

  it("broadcasts to every live subscriber once per transition and stops after unsubscribe (回归护栏 · AC-1 多订阅/解订阅)", async () => {
    // 注册两个独立计数订阅者，解订阅其一，再触发一次成功加载（=loading+success 两次迁移 → 每个存活订阅者各广播两次）。
    // 契约：emit() 对全体存活订阅者各广播一次/迁移；返回的解订阅函数生效后该订阅者不再被广播。
    const { service } = createWiredService();
    let aliveCount = 0;
    let removedCount = 0;
    service.subscribe(() => {
      aliveCount += 1;
    });
    const unsubscribe = service.subscribe(() => {
      removedCount += 1;
    });
    unsubscribe();

    await service.loadFromServer();

    // 存活订阅者：两次状态迁移（loading + success）各广播一次。
    expect(aliveCount).toBe(2);
    // 被解订阅者：解订阅生效后再无广播。
    expect(removedCount).toBe(0);
  });

  it("returns the same snapshot reference across reads without a transition (回归护栏 · AC-2 引用稳定)", () => {
    // useSyncExternalStore 浅比较依赖：无状态迁移时 getSnapshot() 必返同一引用，否则会引用抖动空转。
    const { service } = createWiredService();
    expect(service.getSnapshot()).toBe(service.getSnapshot());
  });

  it("Overview summary money reflects the live account balance (TODO-S3)", async () => {
    const { service } = createWiredService();
    await service.loadFromServer();
    const summary = service.getSummary();

    // 账户级权威余额：usedUsd=100, remainingUsd=60 → total=160。totalKeys=读快照 2 把。
    expect(summary.usedQuotaUsd).toBe(100);
    expect(summary.remainingUsd).toBe(60);
    expect(summary.totalQuotaUsd).toBe(160);
    expect(summary.totalKeys).toBe(2);
  });

  it("keeps connectivity dimension as unknown placeholder (no faked ok) (TODO-S3)", async () => {
    const { service } = createWiredService();
    await service.loadFromServer();
    const summary = service.getSummary();

    // 2026-06-12 收口：连通按已关注分组计——无关注分组 → 全桶 0（不再把未探测 key 计成 unknown，
    // 不伪造 ok 的原契约由「关注组未探测 → unknown 桶」用例继续守护）。
    expect(summary.watchedGroups).toBe(0);
    expect(summary.connectivity).toEqual({ ok: 0, warn: 0, fail: 0, unknown: 0 });
  });

  it("passes through per-dimension no-data spend without 0 or crash (AC-3 / TODO-S4)", async () => {
    const degraded = fakeSnapshot({
      spend: fakeSpend({
        buckets: [],
        money: {
          availability: "no-data",
          windowQuota: null,
          windowQuotaUsd: null,
          source: "none",
          note: "无消耗数据（未开启统计或无消耗）",
        },
        token: { availability: "no-data", note: "无消耗数据（未开启统计或无消耗）" },
      }),
    });
    const { service } = createWiredService(degraded);
    const after = await service.loadFromServer();

    // no-data 如实透传（不替换为 0），余额/keys 不受影响。
    expect(after.spend?.money.availability).toBe("no-data");
    expect(after.spend?.money.windowQuotaUsd).toBeNull();
    expect(after.spend?.token.availability).toBe("no-data");
    expect(after.balance?.usedUsd).toBe(100);
    expect(after.keys.length).toBe(2);
    expect(after.loadState).toBe("success");
  });
});

// ===========================================================================
// change 003-wire-real-groups — 读快照回灌真实分组（state.groups ← snapshot.groups）。
// 契约：回灌成功时真实分组替换 mock 占位；降级 [] 如实置空不回落 mock；未连接前仍 mock 占位；
// per-key groupRequest 健康（mockGroupConnectivityFor）不被本片改动（留切片 B）；回灌不可变 + 广播。
// 全用注入替身（fake loadToolReadSnapshot + fake resolver），不触真实后端 / 不触真实 invoke。
// ===========================================================================

describe("DeployToolStateService · 回灌真实分组 (change 003 · TODO-S1/G1)", () => {
  it("rebacks state.groups from the live snapshot, replacing the mock placeholder (AC-1)", async () => {
    const liveGroups = [
      fakeGroup("vip", { ratio: 1.5, desc: "VIP 通道" }),
      fakeGroup("auto", { ratio: "auto", desc: "自动选组" }),
    ];
    const { service } = createWiredService(fakeSnapshot({ groups: liveGroups }));

    // 回灌前：mock 占位（claude-prod 等 5 条）。
    const before = service.getSnapshot();
    expect(before.groups.map((g) => g.id)).toContain("claude-prod");

    const after = await service.loadFromServer();

    // 回灌后：state.groups 深等于注入的真实分组（非 mock）。
    expect(after.dataSource).toBe("live");
    expect(after.groups).toEqual(liveGroups);
    expect(after.groups.map((g) => g.id)).toEqual(["vip", "auto"]);
    // mock 占位被替换、不残留。
    expect(after.groups.map((g) => g.id)).not.toContain("claude-prod");
  });

  it("reflows an empty groups[] degradation as-is without falling back to mock (AC-3)", async () => {
    // 上游 listGroups 降级致 snapshot.groups=[] → 如实置空，不回落 mock 占位冒充真实。
    const { service } = createWiredService(fakeSnapshot({ groups: [] }));
    const after = await service.loadFromServer();

    expect(after.dataSource).toBe("live");
    expect(after.groups).toEqual([]);
    // 真实空分组态如实呈现，绝不回落 mock 的 claude-prod/openai-proxy/...。
    expect(after.groups.map((g) => g.id)).not.toContain("claude-prod");
  });

  it("keeps mock groups as the pre-load placeholder before any load is triggered (AC-2)", () => {
    // 未触发加载：state.groups 仍为构造期 mock 占位（首屏不空白）。
    const service = createService();
    const groups = service.getSnapshot().groups;

    expect(groups.length).toBe(5);
    expect(groups.map((g) => g.id)).toEqual(["claude-prod", "openai-proxy", "fallback", "research", "media"]);
  });

  it("does NOT change per-key health.groupRequest when reflowing groups (only接列表, AC-5)", async () => {
    // 本片只接分组列表；per-key groupRequest 健康（mockGroupConnectivityFor 产出）回灌前后不变（仍 mock）。
    const { service } = createWiredService(fakeSnapshot({ groups: [fakeGroup("vip")] }));
    const before = service.getSnapshot().keys.find((k) => k.id === "key_codex_fast_01");
    expect(before?.health.groupRequest.status).toBe("timeout"); // mock 占位值

    const after = await service.loadFromServer();
    const key = after.keys.find((k) => k.id === "key_live_extra");

    // 读快照映射来的新 key：groupRequest 仍是读路径透传的 unknown（非本片探测、非本片改动 mock 维度）。
    expect(key?.health.groupRequest.status).toBe("unknown");
    expect(key?.health.groupRequest.dimension).toBe("group-real-request");
  });

  it("returns a new immutable snapshot and broadcasts on a groups reflow (AC-1 不可变/广播)", async () => {
    const { service } = createWiredService(fakeSnapshot({ groups: [fakeGroup("vip")] }));
    const before = service.getSnapshot();
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = await service.loadFromServer();

    // 原快照未被突变（引用不同 + 原 groups 仍为 mock 占位）。
    expect(after).not.toBe(before);
    expect(before.groups.map((g) => g.id)).toContain("claude-prod");
    // 两次状态迁移（loading + success）各广播一次。
    expect(broadcasts).toBe(2);
  });

  it("reflows real groups through refresh() too (shared applyReadSnapshot path)", async () => {
    // refresh 与 loadFromServer 共用 applyReadSnapshot——分组回灌对两触发点一致。
    const { service } = createWiredService(fakeSnapshot({ groups: [fakeGroup("research", { ratio: 0.8 })] }));
    const after = await service.refresh();

    expect(after.groups).toEqual([fakeGroup("research", { ratio: 0.8 })]);
    expect(after.dataSource).toBe("live");
  });
});

describe("DeployToolStateService · 加载错误三态 (TODO-S4)", () => {
  it("classifies an auth rejection as loadState=error with a distinguishable, redacted kind (AC-4)", async () => {
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => {
      throw new DeployNewApiClientError("auth", "Unauthorized");
    });
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver });
    const after = await service.loadFromServer();

    expect(after.loadState).toBe("error");
    expect(after.lastLoadError?.kind).toBe("auth");
    expect(after.lastLoadError?.message).toBeTruthy();
  });

  it("surfaces safe deploy-newapi request diagnostics on client auth failures", async () => {
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => {
      throw new DeployNewApiClientError("auth", "Unauthorized, invalid access token", {
        status: 200,
        details: {
          response: "Unauthorized, invalid access token",
          request: {
            url: "https://deploy-api.com/api/user/self",
            method: "GET",
            userId: "123",
            headers: {
              authorization: "Bearer [redacted]",
              newApiUser: "123",
            },
            token: {
              inputLength: 39,
              normalizedLength: 32,
              inputHadAuthorizationHeader: false,
              inputHadBearerPrefix: true,
              normalizedChanged: true,
              emptyAfterNormalize: false,
            },
          },
        },
      });
    });
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver });
    const after = await service.loadFromServer();

    expect(after.loadState).toBe("error");
    expect(after.lastLoadError?.message).toContain("diagnostics:");
    expect(after.lastLoadError?.message).toContain("url=https://deploy-api.com/api/user/self");
    expect(after.lastLoadError?.message).toContain("newApiUser=123");
    expect(after.lastLoadError?.message).toContain("tokenLen=32");
    expect(after.lastLoadError?.message).toContain("hadBearer=true");
    expect(after.lastLoadError?.message).not.toContain("sk-");
    expect(after.lastLoadError?.message).not.toContain("ACCESS-TOKEN");
  });

  it("classifies a network rejection distinctly and does not replace prior reads with 0 (AC-4)", async () => {
    // 先成功加载一次（有 balance/keys），再让刷新失败——既有读出不被 0 替代。
    const snapshot = fakeSnapshot({ groups: [fakeGroup("vip"), fakeGroup("default")] });
    const loadReadSnapshot = vi
      .fn<LoadReadSnapshotFn>()
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new DeployNewApiClientError("network", "fetch failed"));
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver });

    await service.loadFromServer(); // success
    const after = await service.loadFromServer(); // error

    expect(after.loadState).toBe("error");
    expect(after.lastLoadError?.kind).toBe("network");
    // 既有读出保留（不归 0、不冒充 mock）。
    expect(after.balance?.usedUsd).toBe(100);
    expect(after.keys.length).toBe(2);
    // change 003：失败路径 applyLoadError 不触碰 groups——既有真实分组保留、不被空/ mock 替代。
    expect(after.groups.map((g) => g.id)).toEqual(["vip", "default"]);
  });

  it("records a failure event without swallowing the error (AC-4)", async () => {
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => {
      throw new DeployNewApiClientError("timeout", "timed out");
    });
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver });
    const after = await service.loadFromServer();

    expect(after.events[0].level).toBe("fail");
    // change 011：结构化日志契约——失败事件携带 events.snapshotFailed 键 + kind/detail 参数（非渲染串）。
    expect(after.events[0].messageKey).toBe("events.snapshotFailed");
    expect(after.events[0].params?.kind).toBe("timeout");
  });

  it("defensively redacts unknown (non-classified) errors (AC-5)", async () => {
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => {
      throw new Error(`leak attempt ${FAKE_PLAINTEXT_TOKEN} Bearer ${FAKE_FULL_KEY}`);
    });
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver });
    const after = await service.loadFromServer();

    expect(after.loadState).toBe("error");
    expect(after.lastLoadError?.kind).toBe("unknown");
    // 防御性脱敏：明文/完整 Key 不得出现在错误消息。
    expect(after.lastLoadError?.message).not.toContain(FAKE_PLAINTEXT_TOKEN);
    expect(after.lastLoadError?.message).not.toContain(FAKE_FULL_KEY);
  });
});

describe("DeployToolStateService · 凭据零泄露 (AC-5)", () => {
  it("never lets the resolved plaintext token or a full key into state / events / errors", async () => {
    // 读快照里塞一个疑似完整明文 Key 的字段，确认映射器只透传 masked、不放大完整 Key。
    const snapshot = fakeSnapshot({
      keys: [fakeReadKey("key_claude_prod_main", { maskedKey: "sk-...safe" })],
    });
    const { service } = createWiredService(snapshot);
    const after = await service.loadFromServer();

    const dump = serialize(after);
    // app-state 永不接触明文 token（resolver 在 newapi-client 入口内调用）。
    expect(dump).not.toContain(FAKE_PLAINTEXT_TOKEN);
    expect(dump).not.toContain(FAKE_FULL_KEY);
    // 事件流也不含明文。
    expect(serialize(after.events)).not.toContain(FAKE_PLAINTEXT_TOKEN);
  });

  it("does not call resolveSecret from app-state itself (plaintext lifecycle stays in newapi-client)", async () => {
    const localResolver: SecretResolver = vi.fn(async () => FAKE_PLAINTEXT_TOKEN);
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () => fakeSnapshot());
    const service = createService({ loadReadSnapshot, resolveSecret: localResolver });

    await service.loadFromServer();

    // app-state 只把 resolver 注入下游，不在自身调用它（明文生命周期完全在 newapi-client 入口内）。
    expect(localResolver).not.toHaveBeenCalled();
    expect(loadReadSnapshot.mock.calls[0][0].resolveSecret).toBe(localResolver);
  });
});

describe("DeployToolStateService · 两触发点 (TODO-C1 / AC-L2)", () => {
  it("calls the downstream loader once per trigger (first load + manual refresh)", async () => {
    const { service, loadReadSnapshot } = createWiredService();

    await service.loadFromServer(); // 首次加载（App 挂载触发点）
    await service.refresh(); // 手动刷新触发点

    expect(loadReadSnapshot).toHaveBeenCalledTimes(2);
  });
});

// ===========================================================================
// change 004-wire-real-probe — 接线真双维探针替 mock（probeResults 真源 + per-key 回填）。
// 全用注入替身（fake 现取句柄 + fake 探测原语 + fake 句柄工厂），零真实耗额度 / 不打后端 / 注入固定 now 保确定性。
// ===========================================================================

describe("DeployToolStateService · probeResults 真源字段 (change 004 · TODO-S1)", () => {
  it("initializes probeResults to {} on a fresh service", () => {
    expect(createService().getSnapshot().probeResults).toEqual({});
  });

  it("writes probeResults[groupId] immutably, keeping unaffected subtrees referentially stable (TODO-S1)", async () => {
    const { service } = createProbeWiredService();
    const before = service.getSnapshot();

    const after = await service.testKeyValidity("key_codex_fast_01");

    // 写入该 groupId 的 ProbeResult（key_codex_fast_01 属 openai-proxy 组）。
    expect(after.probeResults["openai-proxy"]).toBeDefined();
    expect(after.probeResults["openai-proxy"].attribution).toBe("healthy");
    // 未受影响子树引用稳定（浅比较友好）：server / groups / watch / clients 引用未变。
    expect(after.server).toBe(before.server);
    expect(after.groups).toBe(before.groups);
    expect(after.watch).toBe(before.watch);
    expect(after.clients).toBe(before.clients);
  });
});

describe("DeployToolStateService · 探测句柄注入 (change 004 · TODO-S2)", () => {
  it("defaults to real handles when none injected (constructible, no network on construction)", () => {
    expect(() => createService()).not.toThrow();
  });

  it("calls the injected reveal handle with the tested tokenId (TODO-S2 / AC-1)", async () => {
    const { service, resolveProbeKey } = createProbeWiredService();
    await service.testKeyValidity("key_codex_fast_01");

    expect(resolveProbeKey).toHaveBeenCalledTimes(1);
    // 被调 tokenId = 被测 key 自身（探针=被测 key）。
    expect(resolveProbeKey.mock.calls[0][1]).toBe("key_codex_fast_01");
    // ctx 透传连接配置 + resolver（明文解析在注入实现内部，app-state 不接触管理明文）。
    expect(resolveProbeKey.mock.calls[0][0].server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    expect(resolveProbeKey.mock.calls[0][0].resolveSecret).toBe(fakeResolver);
  });

  it("calls the injected probe primitive with group/probeKeyId/plaintext/model (TODO-S2 / AC-1)", async () => {
    const { service, probeConnectivity } = createProbeWiredService();
    await service.testGroupConnectivity("key_codex_fast_01");

    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    const input = probeConnectivity.mock.calls[0][0];
    expect(input.groupId).toBe("openai-proxy"); // 被测 key 当前组
    expect(input.probeKeyId).toBe("key_codex_fast_01");
    expect(input.probeKeyPlaintext).toBe(PROBE_PLAINTEXT); // 现取明文经入参 transit
    // change 008-watch-retirement：per-key 链去全局 testModel 跳点 → key.modelLimits 首个非空。
    expect(input.model).toBe("gpt-4.1");
    // deps 注入固定 now（确定性）。
    const deps = probeConnectivity.mock.calls[0][2];
    expect(deps.now()).toEqual(fixedNow);
  });

  it("testGroupProbe uses the configured group probeModel instead of the global watch model", async () => {
    const { service, probeConnectivity } = createProbeWiredService();
    service.updateGroupWatchConfig("openai-proxy", {
      probeKeyId: "key_codex_fast_01",
      probeModel: "deepseek-v4-pro",
    });
    const after = await service.testGroupProbe("openai-proxy");

    const input = probeConnectivity.mock.calls[0][0];
    expect(input.groupId).toBe("openai-proxy");
    expect(input.probeKeyId).toBe("key_codex_fast_01");
    expect(input.model).toBe("deepseek-v4-pro");
    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.groupRequest.model).toBe(
      "deepseek-v4-pro",
    );
  });

  it("testGroupProbe falls back to the group's first model when probeModel is not configured", async () => {
    const { service, probeConnectivity } = createProbeWiredService();
    const after = await service.testGroupProbe("openai-proxy");

    const input = probeConnectivity.mock.calls[0][0];
    // change 008-watch-retirement：per-group 链 = probeModel → 该组 models 首个非空（无全局 testModel 跳点）。
    expect(input.model).toBe("gpt-4.1");
    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.groupRequest.model).toBe("gpt-4.1");
  });
});

describe("DeployToolStateService · testKeyValidity 真探针 (change 004 · TODO-S3)", () => {
  it("probes via the injected primitive (non-mock), stores probeResults, backfills keyValidity, broadcasts once after await (AC-1/AC-3)", async () => {
    const { service, probeConnectivity } = createProbeWiredService({
      result: fakeProbeResult({ attribution: "healthy", dim1: fakeDim1({ valid: true }) }),
    });
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = await service.testKeyValidity("key_codex_fast_01");
    const key = after.keys.find((k) => k.id === "key_codex_fast_01");

    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    expect(after.probeResults["openai-proxy"].attribution).toBe("healthy");
    // keyValidity ≡ dim1ToKeyValidity(dim1)（KeyTable 零改读取面即得真值）。
    expect(key?.health.keyValidity.status).toBe("valid");
    expect(key?.health.keyValidity.checkedAt).toBe(fixedNow.toISOString());
    // 在 await 探针之后广播一次（单次状态迁移）。
    expect(broadcasts).toBe(1);
  });

  it.each([
    ["auth", "disabled"],
    ["permission", "disabled"],
    ["quota", "quota_exceeded"],
    ["network", "unknown"],
    ["timeout", "unknown"],
  ] as const)(
    "maps dim1 errorKind=%s → keyValidity=%s via dim1ToKeyValidity (probe-key-invalid) (AC-3/AC-5)",
    async (errorKind, expected) => {
      const { service } = createProbeWiredService({
        result: fakeProbeResult({
          attribution: "probe-key-invalid",
          dim1: fakeDim1({ valid: false, availableModels: [], errorKind, status: 401 }),
          dim2: null,
        }),
      });
      const after = await service.testKeyValidity("key_codex_fast_01");
      const key = after.keys.find((k) => k.id === "key_codex_fast_01");

      expect(key?.health.keyValidity.status).toBe(expected);
    },
  );

  it("group with no resolvable probe key (reveal returns empty) → unprobeable via primitive short-circuit, zero relay (AC-4)", async () => {
    const { service, probeConnectivity, probeClient } = createProbeWiredService({
      revealPlaintext: "", // 无可作探针 key
      // 用真实原语跑短路路径（不注入 fake probeConnectivity）以证「由 group-monitor 短路产 unprobeable」。
      overrides: { probeConnectivity: undefined },
    });
    // 上一行 overrides 把 probeConnectivity 置 undefined → 走默认真实 probeGroupConnectivity。
    void probeConnectivity;
    const after = await service.testKeyValidity("key_codex_fast_01");

    expect(after.probeResults["openai-proxy"].attribution).toBe("unprobeable");
    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.keyValidity.status).toBe("unknown");
    // 短路：dim1/dim2 一个都没发（零 relay、零耗额度）。
    expect(probeClient.testKeyValidity).not.toHaveBeenCalled();
    expect(probeClient.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("reveal failure (getTokenKey throws) → unprobeable, no relay, not faked-ok / not route-down (§8 风险4)", async () => {
    const { service, probeClient } = createProbeWiredService({
      revealPlaintext: new Error("getTokenKey auth failed"),
      overrides: { probeConnectivity: undefined }, // 真实原语跑短路
    });
    const after = await service.testGroupConnectivity("key_codex_fast_01");

    expect(after.probeResults["openai-proxy"].attribution).toBe("unprobeable");
    // 不伪造「通」、不冤判组路由挂。
    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.groupRequest.status).toBe("unknown");
    expect(probeClient.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("masked read-path key (revealed full key via fake) probes normally — NOT unprobeable (secretRef:'' 不阻断探测契约)", async () => {
    // 模拟读路径 masked key：经 fake 现取拿到真值明文 → 正常探测（非 unprobeable）。
    const { service, probeClient } = createProbeWiredService({
      revealPlaintext: PROBE_PLAINTEXT,
      result: fakeProbeResult({ attribution: "healthy" }),
      overrides: { probeConnectivity: undefined }, // 真实原语，证非短路
    });
    const after = await service.testKeyValidity("key_codex_fast_01");

    expect(after.probeResults["openai-proxy"].attribution).not.toBe("unprobeable");
    // 真实原语经 fake 句柄打了 dim1（非短路）。
    expect(probeClient.testKeyValidity).toHaveBeenCalledTimes(1);
  });
});

describe("DeployToolStateService · testGroupConnectivity 真探针 (change 004 · TODO-S4)", () => {
  it.each([
    ["timeout", 504, "timeout"],
    ["model_unavailable", 404, "model_unavailable"],
    ["network", 0, "blocked"],
    ["server", 500, "blocked"],
    ["quota", 429, "blocked"],
  ] as const)(
    "maps dim2 errorKind=%s → groupRequest=%s via dim2ToGroupConnectivity (AC-3)",
    async (errorKind, status, expected) => {
      const { service } = createProbeWiredService({
        result: fakeProbeResult({
          attribution: "group-route-down",
          dim1: fakeDim1({ valid: true }),
          dim2: fakeDim2({ connected: false, errorKind, status }),
        }),
      });
      const after = await service.testGroupConnectivity("key_codex_fast_01");
      const key = after.keys.find((k) => k.id === "key_codex_fast_01");

      expect(key?.health.groupRequest.status).toBe(expected);
      expect(key?.health.groupRequest.checkedAt).toBe(fixedNow.toISOString());
    },
  );

  it("dim2 connected → groupRequest ok + probeResults written (AC-1/AC-3)", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ attribution: "healthy", dim2: fakeDim2({ connected: true }) }),
    });
    const after = await service.testGroupConnectivity("key_codex_fast_01");

    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.groupRequest.status).toBe("ok");
    expect(after.probeResults["openai-proxy"].attribution).toBe("healthy");
  });

  it("dim1 not passed (dim2=null) → groupRequest标 unknown, not冤判 timeout/blocked (AC-5)", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({
        attribution: "probe-key-invalid",
        dim1: fakeDim1({ valid: false, errorKind: "auth", status: 401 }),
        dim2: null,
      }),
    });
    const after = await service.testGroupConnectivity("key_codex_fast_01");
    const key = after.keys.find((k) => k.id === "key_codex_fast_01");

    expect(key?.health.groupRequest.status).toBe("unknown");
    expect(key?.health.groupRequest.status).not.toBe("timeout");
    expect(key?.health.groupRequest.status).not.toBe("blocked");
  });

  it("does NOT backfill groups[].status — stays unknown/existing (AC-2 / P1-2)", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ groupId: "openai-proxy", attribution: "healthy" }),
    });
    const groupBefore = service.getSnapshot().groups.find((g) => g.id === "openai-proxy");
    const after = await service.testGroupConnectivity("key_codex_fast_01");
    const groupAfter = after.groups.find((g) => g.id === "openai-proxy");

    // GroupSnapshot.status 未被探测回填（保持既有 mock 值 "warn"，不据 probeResults 改写）。
    expect(groupAfter?.status).toBe(groupBefore?.status);
    expect(groupAfter?.status).toBe("warn");
  });
});

describe("DeployToolStateService · 凭据零泄露 + 确定性 + 批量异步 (change 004 · TODO-G1)", () => {
  it("never lets the revealed probe plaintext into state / probeResults / events (AC-6, incl. unprobeable path)", async () => {
    // 成功探测路径：fake 探测原语返回的 ProbeResult 不含明文（原语保障），app-state 也不拼明文进 message/事件。
    const healthy = createProbeWiredService({ revealPlaintext: PROBE_PLAINTEXT });
    const afterOk = await healthy.service.testGroupConnectivity("key_codex_fast_01");
    expect(serialize(afterOk)).not.toContain(PROBE_PLAINTEXT);
    expect(serialize(afterOk.probeResults)).not.toContain(PROBE_PLAINTEXT);
    expect(serialize(afterOk.events)).not.toContain(PROBE_PLAINTEXT);

    // unprobeable 路径（reveal 抛错，真实原语短路）亦无明文。
    const failed = createProbeWiredService({
      revealPlaintext: new Error(`leak ${PROBE_PLAINTEXT}`),
      overrides: { probeConnectivity: undefined },
    });
    const afterUn = await failed.service.testKeyValidity("key_codex_fast_01");
    expect(serialize(afterUn)).not.toContain(PROBE_PLAINTEXT);
  });

  it("is deterministic: fixed now + fake handles → replaying the same intent yields field-equal probeResults / health (AC-7)", async () => {
    const result = fakeProbeResult({ attribution: "healthy" });
    const a = createProbeWiredService({ result }).service;
    const b = createProbeWiredService({ result }).service;

    const afterA = await a.testKeyValidity("key_codex_fast_01");
    const afterB = await b.testKeyValidity("key_codex_fast_01");

    expect(afterA.probeResults).toEqual(afterB.probeResults);
    expect(afterA.keys.find((k) => k.id === "key_codex_fast_01")?.health.keyValidity).toEqual(
      afterB.keys.find((k) => k.id === "key_codex_fast_01")?.health.keyValidity,
    );
  });

  it("testWatchedGroupConnectivity awaits each probe (async) and writes probeResults for every watched GROUP", async () => {
    // change 008-watch-retirement 改源：目标集 = groupWatch 关注分组（watchedGroupIds() 派生），非 key.watched。
    const { service, probeConnectivity } = createProbeWiredService();
    service.toggleGroupWatch("claude-prod", true);
    service.toggleGroupWatch("openai-proxy", true);
    service.toggleGroupWatch("fallback", true);
    const after = await service.testWatchedGroupConnectivity();

    // 三个关注分组各触发一次探测 → 三组 probeResults 写入。
    expect(probeConnectivity).toHaveBeenCalledTimes(3);
    expect(Object.keys(after.probeResults).sort()).toEqual(["claude-prod", "fallback", "openai-proxy"]);
  });

  it("emits a redacted, level-distinguishable event per intent (AC-10)", async () => {
    const { service } = createProbeWiredService({
      result: fakeProbeResult({ attribution: "healthy", dim2: fakeDim2({ connected: true }) }),
    });
    const after = await service.testGroupConnectivity("key_codex_fast_01");

    // 首条事件经 pushEvent 入流、级别可区分（ok 归因 → ok）、结构化键 + 参数全程无明文（change 011 迁移）。
    expect(after.events[0].level).toBe("ok");
    expect(after.events[0].messageKey).toBe("events.groupRequestResult");
    expect(serialize(after.events[0])).not.toContain(PROBE_PLAINTEXT);
    expect(after.events[0].tokenId).toBe("key_codex_fast_01");
  });
});

describe("DeployToolStateService · mock 退场 + 无自动探测路径 (change 004 · TODO-G2)", () => {
  it("does not auto-probe: probeResults stays {} when no intent is triggered (AC-8)", () => {
    const { service } = createProbeWiredService();
    // 构造后不触发任何 test intent、不推进时间 → 无自动回路写 probeResults。
    expect(service.getSnapshot().probeResults).toEqual({});
  });

  it("mock probe functions are no longer exported from mockDeployNewApi (test path retired, AC-9)", async () => {
    const mockModule = (await import("../lib/mockDeployNewApi")) as Record<string, unknown>;
    expect(mockModule.mockKeyValidityFor).toBeUndefined();
    expect(mockModule.mockGroupConnectivityFor).toBeUndefined();
  });
});

// ===========================================================================
// change 008-watch-retirement — WatchConfig 删字段（testModel/realRequestEnabled）+
// 三条选模型链重定义（去全局 testModel 跳点、补 dim1.availableModels 末位兜底）+
// testWatchedGroupConnectivity 改源（key.watched → watchedGroupIds()，监控单元收口为分组）。
// 全用注入替身 + 固定 now 保确定性；unprobeable 短路用真实原语跑（probeConnectivity: undefined）。
// ===========================================================================

/** change 008 夹具：清空某 key 的 modelLimits + 某组的 models（构造回退链前序跳点皆空）。 */
const stateWithoutModelSources = () => {
  const state = createMockDeployNewApiState();
  state.keys = state.keys.map((key) =>
    key.id === "key_codex_fast_01" ? { ...key, modelLimits: [] } : key,
  );
  state.groups = state.groups.map((group) =>
    group.id === "openai-proxy" ? { ...group, models: [] } : group,
  );
  return state;
};

describe("DeployToolStateService · WatchConfig 字段退场 (change 008 · TODO-S1 / AC-1)", () => {
  it("mock initial watch shapes carry neither testModel nor realRequestEnabled keys", () => {
    // 契约：字段退场后 mock 初值（empty/mock 两构造点）不得再带这两个键（运行时形状与类型同步收缩）。
    const mockWatch = createMockDeployNewApiState().watch as unknown as Record<string, unknown>;
    const emptyWatch = createEmptyDeployNewApiState().watch as unknown as Record<string, unknown>;
    for (const watch of [mockWatch, emptyWatch]) {
      expect("testModel" in watch).toBe(false);
      expect("realRequestEnabled" in watch).toBe(false);
    }
  });
});

describe("DeployToolStateService · updateWatchConfig 非法值拒绝 (settings 002 · AC-2 异常路径)", () => {
  it("rejects below-bound probeIntervalMs / timeoutMs via the intent with distinguishable errors; state unpolluted", () => {
    // 契约（settings 002 · AC-2 后半句；010 节奏简化后可配项 = 全局探测频率 + 全局超时）：设置页只透传，
    // 非法值由 app-state 既有 withWatchConfig 下限校验以可区分错误拒绝，且拒绝后 state 不被污染（保持原值）。
    const service = createService();
    const before = service.getSnapshot().watch;

    expect(() => service.updateWatchConfig({ probeIntervalMs: 1_000 })).toThrow(/>= 15000ms/);
    expect(() => service.updateWatchConfig({ timeoutMs: 500 })).toThrow(/>= 1000ms/);

    const after = service.getSnapshot().watch;
    expect(after.probeIntervalMs).toBe(before.probeIntervalMs);
    expect(after.timeoutMs).toBe(before.timeoutMs);
  });
});

describe("DeployToolStateService · 探测模型回退链新口径 (change 008 · TODO-S1 / AC-2)", () => {
  it("per-key chain: every hop empty → rejects with a distinguishable error (不静默、不伪造)", async () => {
    const { service, probeConnectivity } = createProbeWiredService({
      overrides: { initialState: stateWithoutModelSources() },
    });
    await expect(service.testKeyValidity("key_codex_fast_01")).rejects.toThrow(
      /No probe model is available for key_codex_fast_01/,
    );
    expect(probeConnectivity).not.toHaveBeenCalled(); // 选不出模型 → 零探测、零 relay。
  });

  it("per-key chain: probeResults dim1.availableModels is the last fallback hop (前序皆空 → 取 m1)", async () => {
    const state = stateWithoutModelSources();
    state.probeResults = {
      "openai-proxy": fakeProbeResult({
        groupId: "openai-proxy",
        dim1: fakeDim1({ availableModels: ["m1"] }),
      }),
    };
    const { service, probeConnectivity } = createProbeWiredService({
      overrides: { initialState: state },
    });
    await service.testKeyValidity("key_codex_fast_01");
    expect(probeConnectivity.mock.calls[0][0].model).toBe("m1");
  });

  it("per-group chain: dim1.availableModels fallback + distinguishable error (P2-1 对称覆盖)", async () => {
    // 末位兜底：probeModel 未配、组 models 空 → 取 probeResults dim1.availableModels 首个。
    const withProbed = stateWithoutModelSources();
    withProbed.probeResults = {
      "openai-proxy": fakeProbeResult({
        groupId: "openai-proxy",
        dim1: fakeDim1({ availableModels: ["m2"] }),
      }),
    };
    const probed = createProbeWiredService({ overrides: { initialState: withProbed } });
    await probed.service.testGroupProbe("openai-proxy");
    expect(probed.probeConnectivity.mock.calls[0][0].model).toBe("m2");

    // 全空 → 可区分错误（不再回退已删除的全局 watch.testModel）。
    const bare = createProbeWiredService({ overrides: { initialState: stateWithoutModelSources() } });
    await expect(bare.service.testGroupProbe("openai-proxy")).rejects.toThrow(
      /No probe model is available for group openai-proxy/,
    );
  });
});

describe("DeployToolStateService · testWatchedGroupConnectivity 改源 (change 008 · TODO-S2 / AC-3/AC-4)", () => {
  it("AC-3: probes each watched group once (probeKeyId / deterministic first key), unprobeable no-candidate group does not abort the batch, key.watched is irrelevant", async () => {
    const state = createMockDeployNewApiState();
    // g3：无任何候选探针的组（无 key 挂载）。
    state.groups = [
      ...state.groups,
      {
        id: "empty-group",
        label: "empty-group",
        routeHint: "",
        ratio: 1,
        modelFamilies: [],
        models: ["gpt-4.1-mini"],
        status: "unknown",
      },
    ];
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service, probeClient, resolveProbeKey } = createProbeWiredService({
      // 真实原语（probeConnectivity: undefined）跑 004 unprobeable 短路真路径。
      overrides: { initialState: state, probeConnectivity: undefined, runtimeCacheStore: cacheStore },
    });
    // g1（openai-proxy）配 probeKeyId；g2（claude-prod）未配 → 组内确定性首个；g3（empty-group）无候选。
    service.toggleGroupWatch("openai-proxy", true);
    service.updateGroupWatchConfig("openai-proxy", { probeKeyId: "key_codex_fast_01" });
    service.toggleGroupWatch("claude-prod", true);
    service.toggleGroupWatch("empty-group", true);

    const after = await service.testWatchedGroupConnectivity();

    // 三个关注分组各落一条 probeResults；g3 = unprobeable（不抛、不中断 g1/g2）。
    expect(Object.keys(after.probeResults).sort()).toEqual(["claude-prod", "empty-group", "openai-proxy"]);
    expect(after.probeResults["empty-group"].attribution).toBe("unprobeable");
    expect(after.probeResults["claude-prod"].attribution).toBe("healthy");
    expect(after.probeResults["openai-proxy"].attribution).toBe("healthy");
    // key.watched 不影响目标集：key_backup_ha.watched=true 但 fallback 组未被关注 → 未探测。
    expect(after.probeResults["fallback"]).toBeUndefined();
    // g1 用配置探针、g2 用该组确定性首个 key（probeTokenForGroup 口径，非 suggestProbeKey）。
    expect(resolveProbeKey.mock.calls.map((call) => call[1]).sort()).toEqual([
      "key_claude_prod_main",
      "key_codex_fast_01",
    ]);
    // g3 零 relay：dim1 仅被 g1/g2 各调一次。
    expect(probeClient.testKeyValidity).toHaveBeenCalledTimes(2);

    // 007 写点回归：批量（含 unprobeable 落点）后 runtime-cache 落盘覆盖全部三组。
    await service.flushRuntimeCache();
    expect(Object.keys(cacheStore.saved?.probeResults ?? {}).sort()).toEqual([
      "claude-prod",
      "empty-group",
      "openai-proxy",
    ]);
  });

  it("AC-4: empty watchedGroupIds() → no-op + one info event, zero relay / zero probe calls, no throw", async () => {
    const { service, probeConnectivity, resolveProbeKey, probeClient } = createProbeWiredService();
    const eventsBefore = service.getSnapshot().events.length;

    const after = await service.testWatchedGroupConnectivity();

    expect(probeConnectivity).not.toHaveBeenCalled();
    expect(resolveProbeKey).not.toHaveBeenCalled();
    expect(probeClient.testKeyValidity).not.toHaveBeenCalled();
    expect(after.probeResults).toEqual({});
    // 一条 info 级引导事件入流（「去分组页 ★ 关注」语义）。change 011：去 translate-at-push——
    // 入流的是结构化键（渲染期按当前语言翻译），不再是 push 时渲染好的串。
    expect(after.events.length).toBe(eventsBefore + 1);
    expect(after.events[0].level).toBe("info");
    expect(after.events[0].messageKey).toBe("events.noWatchedGroups");
  });

  it("逐组 catch 隔离：单组选模型可区分错误不中断其余组", async () => {
    const state = createMockDeployNewApiState();
    // claude-prod 无任何模型来源（组 models 清空 + 该组 key modelLimits 清空 + 无 probeResults）→ 该组报错。
    state.keys = state.keys.map((key) =>
      key.groupId === "claude-prod" ? { ...key, modelLimits: [] } : key,
    );
    state.groups = state.groups.map((group) =>
      group.id === "claude-prod" ? { ...group, models: [] } : group,
    );
    const { service } = createProbeWiredService({ overrides: { initialState: state } });
    service.toggleGroupWatch("claude-prod", true);
    service.toggleGroupWatch("openai-proxy", true);

    const after = await service.testWatchedGroupConnectivity();

    // claude-prod 失败被逐组隔离（fail 事件、无结果），openai-proxy 照常探测。
    expect(after.probeResults["openai-proxy"]).toBeDefined();
    expect(after.probeResults["claude-prod"]).toBeUndefined();
    expect(
      after.events.some(
        (event) =>
          event.level === "fail" &&
          event.messageKey === "events.watchedGroupTestFailed" &&
          event.params?.group === "claude-prod",
      ),
    ).toBe(true);
  });
});

// ===========================================================================
// change 005-wire-ratio-loop — on-refresh 倍率捕获 → append+裁剪 → 检测涨跌 → 产 ratio-change。
// 契约：applyReadSnapshot 回灌 groups 后经 group-monitor 三纯函数捕获组倍率 RatioSample → append
//   ratioHistory[groupId]（裁剪保留最近 N=50 点）→ detectRatioChange vs 历史末项 → 达阈值 buildRatioChangeEvent
//   入独立结构化流 ratioEvents（+ 人读摘要 EventLogEntry）→ emit 一次（非每组）。
// 同步收口 idGen（注入单调序号、pushEvent id 由数组长度改 evt-<seq>-<now>）。
// 全用注入替身（fake loadReadSnapshot + fake resolver + 固定 now + 固定 idGen），零真实端点 / 零 relay / 零额度。
// ===========================================================================

/** 从 0 起的固定单调序号工厂（注入 idGen，保重放确定，AC-6）。每次调用产 "0","1","2",...。 */
const fixedIdGen = (): (() => string) => {
  let seq = 0;
  return () => String(seq++);
};

/** 注入一个解析为「按调用次序依次返回」的 fake 加载器 + fake resolver + 固定 idGen 的 service（多次 refresh 用）。 */
const createRatioWiredService = (
  snapshots: ToolReadSnapshot[],
  overrides: Partial<StateServiceOptions> = {},
) => {
  const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>();
  for (const snap of snapshots) loadReadSnapshot.mockResolvedValueOnce(snap);
  const service = createService({
    loadReadSnapshot,
    resolveSecret: fakeResolver,
    idGen: fixedIdGen(),
    ...overrides,
  });
  return { service, loadReadSnapshot };
};

describe("DeployToolStateService · on-refresh 倍率捕获 (change 005 · TODO-S4)", () => {
  it("captures a RatioSample per group into ratioHistory and broadcasts once on refresh (AC-1)", async () => {
    const groups = [
      fakeGroup("vip", { ratio: 1.5 }),
      fakeGroup("std", { ratio: 1 }),
    ];
    const { service } = createRatioWiredService([fakeSnapshot({ groups })]);
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = await service.loadFromServer();

    // 每组 append 一个 RatioSample（ratio 透传 self/groups、capturedAt = 注入 now）。
    expect(after.ratioHistory.vip).toHaveLength(1);
    expect(after.ratioHistory.std).toHaveLength(1);
    expect(after.ratioHistory.vip[0]).toMatchObject({ groupId: "vip", ratio: 1.5 });
    expect(after.ratioHistory.vip[0].capturedAt).toBe(fixedNow.toISOString());
    expect(after.ratioHistory.std[0]).toMatchObject({ groupId: "std", ratio: 1 });
    // 两次状态迁移（loading + success）各广播一次——倍率捕获不额外 emit（非每组广播）。
    expect(broadcasts).toBe(2);
  });

  it("first refresh has no history baseline → only appends, produces no ratio-change (AC-2)", async () => {
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1.5 })] }),
    ]);
    const after = await service.loadFromServer();

    expect(after.ratioHistory.vip).toHaveLength(1);
    // 首次无历史基准 → detectRatioChange 返 none → 不产事件。
    expect(after.ratioEvents).toEqual([]);
  });

  it("a changed ratio vs the previous refresh produces exactly one ratio-change with direction/magnitude/old-new (AC-2)", async () => {
    // 第一次 ratio=1（无历史→无事件）；第二次 ratio=2（涨 100%）→ 1 条 up 事件。
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1 })] }),
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 2 })] }),
    ]);
    await service.loadFromServer();
    const after = await service.refresh();

    // 历史 append 两点。
    expect(after.ratioHistory.vip).toHaveLength(2);
    // 产 1 条 ratio-change（结构化流 ratioEvents）：方向 up、幅度 100%、旧 1 → 新 2、rce- 确定 id、ts。
    expect(after.ratioEvents).toHaveLength(1);
    const event = after.ratioEvents[0];
    expect(event).toMatchObject({
      type: "ratio-change",
      groupId: "vip",
      direction: "up",
      magnitudePct: 100,
      oldRatio: 1,
      newRatio: 2,
    });
    expect(event.id).toMatch(/^rce-\d+-/);
    expect(event.ts).toBe(fixedNow.toISOString());
    // 人读摘要事件入 events 流（最新在前 → events[0]），级别 warn（涨）。change 011：结构化
    // ratioUp 键 + {group}/{old}/{new}/{pct} 参数（替代 ratioChangeMessage 渲染串），渲染期插值含组/旧新。
    expect(after.events[0].level).toBe("warn");
    expect(after.events[0].messageKey).toBe("events.ratioUp");
    expect(after.events[0].params).toMatchObject({ group: "vip", old: 1, new: 2, pct: "100%" });
    const rendered = formatEventMessage("en", after.events[0].messageKey, after.events[0].params);
    expect(rendered).toContain("vip");
    expect(rendered).toContain("1 → 2");
  });

  it("a downward ratio change is detected and logged at info level (AC-2)", async () => {
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 2 })] }),
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1 })] }),
    ]);
    await service.loadFromServer();
    const after = await service.refresh();

    expect(after.ratioEvents).toHaveLength(1);
    expect(after.ratioEvents[0]).toMatchObject({ direction: "down", magnitudePct: -50, oldRatio: 2, newRatio: 1 });
    expect(after.events[0].level).toBe("info");
    expect(after.events[0].messageKey).toBe("events.ratioDown");
  });

  it("two refreshes with an unchanged ratio only append, never produce a ratio-change (AC-3)", async () => {
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1.5 })] }),
      fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1.5 })] }),
    ]);
    await service.loadFromServer();
    const after = await service.refresh();

    // 历史 +1（共 2 点，超窗才裁剪），但 ratio 不变 → detect none → 不产事件。
    expect(after.ratioHistory.vip).toHaveLength(2);
    expect(after.ratioEvents).toEqual([]);
  });

  it("auto/unknown ratios append the three-state value but never produce a ratio-change (AC-4)", async () => {
    // 第一次数值 1，第二次 "auto"（不可比）→ append 但不产事件；第三次 "unknown" 亦不产。
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1 })] }),
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: "auto" })] }),
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: "unknown" })] }),
    ]);
    await service.loadFromServer();
    const afterAuto = await service.refresh();
    expect(afterAuto.ratioHistory.g.at(-1)?.ratio).toBe("auto");
    expect(afterAuto.ratioEvents).toEqual([]);

    const afterUnknown = await service.refresh();
    expect(afterUnknown.ratioHistory.g.at(-1)?.ratio).toBe("unknown");
    expect(afterUnknown.ratioEvents).toEqual([]);
  });

  it("a zero baseline still produces a ratio-change with direction but magnitudePct=null (no ∞) (AC-4b)", async () => {
    // 上次 ratio=0、本次非 0 → 经 group-monitor 产方向可判 + magnitudePct=null（无可比基准、不落 ∞）→ 仍产事件。
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: 0 })] }),
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1.5 })] }),
    ]);
    await service.loadFromServer();
    const after = await service.refresh();

    expect(after.ratioEvents).toHaveLength(1);
    expect(after.ratioEvents[0]).toMatchObject({ direction: "up", magnitudePct: null, oldRatio: 0, newRatio: 1.5 });
    // 人读摘要幅度标 n/a（不落 ∞）——change 011 后承载在 {pct} 参数。
    expect(after.events[0].params?.pct).toBe("n/a");
  });

  it("passes through 006-filled groups models/modelFamilies without re-filling them (AC-5)", async () => {
    const liveGroups = [
      fakeGroup("vip", { ratio: 1.5, models: ["m-a", "m-b"], modelFamilies: ["fam-x"] }),
    ];
    const { service } = createRatioWiredService([fakeSnapshot({ groups: liveGroups })]);
    const after = await service.loadFromServer();

    // groups 透传 006 填实值（本片不补全）；ratio 捕获不改 models/modelFamilies。
    expect(after.groups[0].models).toEqual(["m-a", "m-b"]);
    expect(after.groups[0].modelFamilies).toEqual(["fam-x"]);
    expect(after.groups).toEqual(liveGroups);
  });

  it("captures ratios over many refreshes and trims ratioHistory to the most recent 50 (AC-1 裁剪)", async () => {
    // 60 次 refresh，每次 ratio 递增 → 历史裁剪保留最近 50 点（最旧被裁），末项为最后一次。
    const snapshots: ToolReadSnapshot[] = [];
    for (let i = 0; i < 60; i += 1) {
      snapshots.push(fakeSnapshot({ groups: [fakeGroup("g", { ratio: i + 1 })] }));
    }
    const { service } = createRatioWiredService(snapshots);
    let after = service.getSnapshot();
    for (let i = 0; i < 60; i += 1) {
      after = await service.refresh();
    }

    expect(after.ratioHistory.g).toHaveLength(50);
    // 裁剪保留最近 50：第一点 ratio = 11（前 10 被裁），末点 = 60。
    expect(after.ratioHistory.g[0].ratio).toBe(11);
    expect(after.ratioHistory.g.at(-1)?.ratio).toBe(60);
  });

  it("multiple groups changing in one refresh produce multiple ratio-change events, emit once (AC-1/AC-2)", async () => {
    const { service } = createRatioWiredService([
      fakeSnapshot({ groups: [fakeGroup("a", { ratio: 1 }), fakeGroup("b", { ratio: 1 })] }),
      fakeSnapshot({ groups: [fakeGroup("a", { ratio: 2 }), fakeGroup("b", { ratio: 3 })] }),
    ]);
    await service.loadFromServer();
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });
    const after = await service.refresh();

    // 两组各产 1 条 ratio-change（共 2 条）。
    expect(after.ratioEvents).toHaveLength(2);
    expect(after.ratioEvents.map((e) => e.groupId).sort()).toEqual(["a", "b"]);
    // 第二次 refresh = loading + success 两次迁移各广播一次（倍率多事件不额外 emit）。
    expect(broadcasts).toBe(2);
  });

  it("a degraded empty groups[] does not grow ratioHistory, produce events, or crash (AC 异常场景)", async () => {
    const { service } = createRatioWiredService([fakeSnapshot({ groups: [] })]);
    const after = await service.loadFromServer();

    expect(after.ratioHistory).toEqual({});
    expect(after.ratioEvents).toEqual([]);
    expect(after.loadState).toBe("success");
  });

  it("a failed load does not capture ratios; prior ratioHistory is preserved (AC 异常场景)", async () => {
    // 先成功捕获一次（有历史），再让刷新失败——既有 ratioHistory 不被改、不产新事件。
    const loadReadSnapshot = vi
      .fn<LoadReadSnapshotFn>()
      .mockResolvedValueOnce(fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1 })] }))
      .mockRejectedValueOnce(new DeployNewApiClientError("network", "fetch failed"));
    const service = createService({ loadReadSnapshot, resolveSecret: fakeResolver, idGen: fixedIdGen() });

    await service.loadFromServer(); // success: append 1 点
    const after = await service.loadFromServer(); // error: 不捕获

    expect(after.loadState).toBe("error");
    expect(after.ratioHistory.g).toHaveLength(1); // 历史保留、不增
    expect(after.ratioEvents).toEqual([]);
  });

  it("ratio capture / detection / event runs with zero relay (cost separation, AC-8)", async () => {
    // 注入 fake 探测三件套 spy，跑一次会产事件的 refresh，断言倍率回路全程未触发任何 dim1/dim2 relay。
    const probeClient = makeFakeProbeClient();
    const probeConnectivity = vi.fn<ProbeConnectivityFn>(async () => fakeProbeResult());
    const { service } = createRatioWiredService(
      [
        fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1 })] }),
        fakeSnapshot({ groups: [fakeGroup("g", { ratio: 2 })] }),
      ],
      {
        createProbeClient: () => probeClient,
        probeConnectivity,
      },
    );
    await service.loadFromServer();
    const after = await service.refresh();

    expect(after.ratioEvents).toHaveLength(1); // 确实产了事件
    // 倍率回路零 relay / 零探测原语调用（成本分离硬约束）。
    expect(probeConnectivity).not.toHaveBeenCalled();
    expect(probeClient.testKeyValidity).not.toHaveBeenCalled();
    expect(probeClient.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("threshold suppresses sub-threshold ratio-change events but still appends history (AC-10)", async () => {
    // 直 import group-monitor 纯函数验证：阈值 50% 时 |10%| 变化不产事件，但 detect 仍算方向/幅度。
    const prev: RatioSample = { groupId: "g", ratio: 1, capturedAt: fixedNow.toISOString() };
    const curr: RatioSample = { groupId: "g", ratio: 1.1, capturedAt: fixedNow.toISOString() };
    const detection = detectRatioChange(prev, curr);
    expect(detection.direction).toBe("up");
    expect(detection.magnitudePct).toBeCloseTo(10, 5);
    // 阈值 50 → |10| < 50 → 不产事件。
    const deps = { now: () => fixedNow, idGen: fixedIdGen() };
    expect(buildRatioChangeEvent(detection, deps, 50)).toBeNull();
    // 缺省阈值（任何变化）→ 产事件。
    expect(buildRatioChangeEvent(detection, { now: () => fixedNow, idGen: fixedIdGen() })).not.toBeNull();
  });

  it("does not auto-capture ratios: ratioHistory stays {} when no refresh is triggered (AC-9)", () => {
    const service = createService({ idGen: fixedIdGen() });
    // 构造后不触发任何 refresh、不推进时间 → 无 auto 倍率回路写 ratioHistory。
    expect(service.getSnapshot().ratioHistory).toEqual({});
    expect(service.getSnapshot().ratioEvents).toEqual([]);
  });

  it("ratioHistory / ratioEvents are runtime-only and never enter the persisted slice (AC-7)", async () => {
    const store = createInMemorySettingsStore();
    const { service } = createRatioWiredService(
      [
        fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1 })] }),
        fakeSnapshot({ groups: [fakeGroup("g", { ratio: 2 })] }),
      ],
      { settingsStore: store },
    );
    await service.loadFromServer();
    await service.refresh();
    // 有 ratioHistory + ratioEvents 后触发一次落盘（经一个会落盘的设置变更）。
    service.updateServerProfile({ displayName: "renamed" });
    // 等 fire-and-forget 落盘完成。
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store.saved).not.toBeNull();
    const serialized = JSON.stringify(store.saved);
    expect(serialized).not.toContain("ratioHistory");
    expect(serialized).not.toContain("ratioEvents");
    expect(serialized).not.toContain("capturedAt");
  });
});

describe("DeployToolStateService · 注入 idGen + pushEvent id 收口 (change 005 · TODO-S2/S3)", () => {
  it("pushEvent ids use the injected monotonic idGen (evt-<seq>-<now>), not events.length (AC-6)", () => {
    const service = createService({ idGen: fixedIdGen() });
    // 触发三次 pushEvent（任意会 pushEvent 的 intent）。
    service.pauseMonitor(true);
    service.pauseMonitor(false);
    service.pauseMonitor(true);
    // 最新在前：本次推的 3 条在最前（其后是 mock 夹具 seed 的 2 条占位 evt_group_ok/evt_codex_saved，
    // 那是 fixture 字面 id、非 pushEvent 产出，不在本契约范围）。只断言 pushEvent 新产的 3 条。
    const pushed = service.getSnapshot().events.slice(0, 3);

    // id 形如 evt-<seq>-<iso>，绝不含 events.length 旧格式 evt_N_。
    for (const event of pushed) {
      expect(event.id).toMatch(/^evt-\d+-/);
      expect(event.id).not.toMatch(/^evt_\d+_/);
    }
    // 单调序号：两两 id 不同（同毫秒 fixedNow 下亦不撞——序号保唯一）。
    const ids = pushed.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("monotonic seq never reuses: deleting a middle event then pushing a new one does not collide with history (AC-6)", () => {
    const service = createService({ idGen: fixedIdGen() });
    service.pauseMonitor(true); // seq 0
    service.pauseMonitor(false); // seq 1
    const idsBefore = service.getSnapshot().events.map((e) => e.id);

    // 模拟「删中间一条」后再 push：序号继续递增（非数组长度回退）→ 新 id 不与历史撞。
    service.pauseMonitor(true); // seq 2
    const newId = service.getSnapshot().events[0].id;
    expect(idsBefore).not.toContain(newId);
    expect(newId).toMatch(/^evt-2-/);
  });

  it("is deterministic: fixed now + fixed idGen → replaying the same refresh sequence yields field-equal ratio state (AC-6)", async () => {
    const snaps = (): ToolReadSnapshot[] => [
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: 1 })] }),
      fakeSnapshot({ groups: [fakeGroup("g", { ratio: 2 })] }),
    ];
    const a = createRatioWiredService(snaps()).service;
    const b = createRatioWiredService(snaps()).service;

    await a.loadFromServer();
    const afterA = await a.refresh();
    await b.loadFromServer();
    const afterB = await b.refresh();

    // 重放同序列 → ratioHistory / ratioEvents（含 id/ts/排序）逐字段相等。
    expect(afterA.ratioHistory).toEqual(afterB.ratioHistory);
    expect(afterA.ratioEvents).toEqual(afterB.ratioEvents);
  });

  it("the default (non-injected) idGen mints monotonic evt- ids decoupled from array length", () => {
    // 不注入 idGen → 默认进程内单调 seq 工厂；连发事件 id 两两不同（序号唯一）。
    const service = createService();
    service.pauseMonitor(true);
    service.pauseMonitor(false);
    // 只取本次 pushEvent 新产的 2 条（其后为 mock seed 的 fixture 占位 id，非本契约）。
    const ids = service.getSnapshot().events.slice(0, 2).map((e) => e.id);
    expect(ids.every((id) => /^evt-\d+-/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ===========================================================================
// change 006-group-watch-state — 分组关注 / 探针配置 intents + selector + 持久化接线。
// 契约：toggleGroupWatch/updateGroupWatchConfig/setGroupProbeKey 不可变写 groupWatch[groupId] + 落盘 + emit；
//   watchedGroupIds/isDedicatedProbe 纯派生不另存；setGroupProbeKey 内调 group-monitor/003 suggestProbeKey；
//   ★ 与 key.watched 并存、互不写对方；★ intent 本身零定时器 / 零自动探测（自动探测唯一由调度回路驱动）。
// 全用注入内存 store + 固定 now/idGen，零真实端点 / 零 relay / 零额度消耗。
// ===========================================================================

describe("DeployToolStateService · groupWatch 初值 + 类型 (change 006 · TODO-S1/S2)", () => {
  it("initializes groupWatch to {} on a fresh service (AC-1/AC-2 初值侧)", () => {
    expect(createService().getSnapshot().groupWatch).toEqual({});
  });

  it("watchedGroupIds is [] on a fresh service (no faked watch)", () => {
    expect(createService().watchedGroupIds()).toEqual([]);
  });

  it("KeySnapshot has no role field (角色派生而非真源, AC-8 锚点)", () => {
    // models.ts KeySnapshot 不加 role——角色由 isDedicatedProbe from groupWatch 派生。
    const key = createService().getSnapshot().keys[0];
    expect("role" in key).toBe(false);
  });
});

describe("DeployToolStateService · toggleGroupWatch (change 006 · TODO-S3 / AC-1)", () => {
  it("writes groupWatch[id].watched (default-init the entry), persists, broadcasts once", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore });
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const after = service.toggleGroupWatch("g1"); // 该组无 config → 默认初始化后置 watched

    expect(after.groupWatch.g1.watched).toBe(true);
    expect(after.groupWatch.g1.groupId).toBe("g1");
    expect(broadcasts).toBe(1);
    // 落盘（fire-and-forget）——等微任务跑完。
    await Promise.resolve();
    await Promise.resolve();
    expect(settingsStore.saved?.groupWatch?.g1.watched).toBe(true);
  });

  it("toggles back to false on a second call; explicit arg is idempotent", () => {
    const service = createService();
    expect(service.toggleGroupWatch("g1").groupWatch.g1.watched).toBe(true);
    expect(service.toggleGroupWatch("g1").groupWatch.g1.watched).toBe(false);
    // 显式置 true 幂等。
    expect(service.toggleGroupWatch("g1", true).groupWatch.g1.watched).toBe(true);
    expect(service.toggleGroupWatch("g1", true).groupWatch.g1.watched).toBe(true);
  });

  it("returns a new immutable snapshot (prior snapshot not mutated)", () => {
    const service = createService();
    const before = service.getSnapshot();
    const after = service.toggleGroupWatch("g1");
    expect(after).not.toBe(before);
    expect(before.groupWatch).toEqual({}); // 原快照未被突变
  });
});

describe("DeployToolStateService · updateGroupWatchConfig (change 006 · TODO-S3 / AC-6)", () => {
  it("shallow-merges patch, keeping unpatched fields", () => {
    const service = createService();
    service.toggleGroupWatch("g1", true);
    const after = service.updateGroupWatchConfig("g1", { probeModel: "m-lite" });

    // 浅合并：watched 不丢、probeModel 写入。
    expect(after.groupWatch.g1.watched).toBe(true);
    expect(after.groupWatch.g1.probeModel).toBe("m-lite");
  });

  it("default-inits the entry when the group has no config yet", () => {
    const service = createService();
    const after = service.updateGroupWatchConfig("g1", { probeModel: "m-x" });
    expect(after.groupWatch.g1).toMatchObject({ groupId: "g1", watched: false, probeModel: "m-x" });
  });

  // 010 节奏简化：per-group probeIntervalMs 已退场（频率升全局 watch.probeIntervalMs，
  // 下限校验随迁 withWatchConfig——见「rejects below-bound probeIntervalMs / timeoutMs」用例）。
  // 012 启停收口：per-group probeEnabled 已退场（关注即探测，patch 面 = probeModel）。

  it("patch cannot change the group's key (groupId stays the record key)", () => {
    const service = createService();
    service.toggleGroupWatch("g1", true);
    // 即便 patch 带 groupId:"hijack"，写入条目的 groupId 仍恒为该组 key g1。
    const patch: Partial<GroupWatchConfig> = { groupId: "hijack" };
    const after = service.updateGroupWatchConfig("g1", patch);
    expect(after.groupWatch.g1.groupId).toBe("g1");
  });
});

describe("DeployToolStateService · setGroupProbeKey 内调 003 求解 (change 006 · TODO-S4 / AC-3)", () => {
  it("fills probeKeyId/probeModel from suggestProbeKey for a group with candidate keys + dim1 models", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore });
    // mock 初值：key_codex_fast_01 挂 openai-proxy 组（唯一一把）→ 求解挑它。先注入 probeResults[openai-proxy].dim1。
    // 用 testKeyValidity 落一个 probeResults（含 dim1.availableModels）——但那会走探测；
    // 改为直接构造一个有 probeResults 的 service 更干净：经 createProbeWiredService 落探测结果。
    const after = service.setGroupProbeKey("openai-proxy");

    // openai-proxy 组唯一候选 key = key_codex_fast_01 → 求解挑它（确定性）。
    expect(after.groupWatch["openai-proxy"].probeKeyId).toBe("key_codex_fast_01");
    // 无 probeResults["openai-proxy"] → availableModels undefined → probeModel undefined（未探测组不臆造）。
    expect(after.groupWatch["openai-proxy"].probeModel).toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();
    expect(settingsStore.saved?.groupWatch?.["openai-proxy"].probeKeyId).toBe("key_codex_fast_01");
  });

  it("picks the deterministic smallest id among multiple candidate keys (via 003)", () => {
    const service = createService();
    // claude-prod 组 mock 只有 key_claude_prod_main 一把——构造一个多 key 组场景：把两把 key 切到同组。
    service.switchGroup("key_research_limit", "claude-prod"); // 现 claude-prod 有 key_claude_prod_main + key_research_limit
    const after = service.setGroupProbeKey("claude-prod");
    // 两候选 id 字典序最小：key_claude_prod_main < key_research_limit。
    expect(after.groupWatch["claude-prod"].probeKeyId).toBe("key_claude_prod_main");
  });

  it("fills probeModel from probeResults[groupId].dim1.availableModels when present (via 003)", async () => {
    // 先经真探针落一个 probeResults[openai-proxy].dim1.availableModels，再 setGroupProbeKey 取轻量项。
    const { service } = createProbeWiredService({
      result: fakeProbeResult({
        groupId: "openai-proxy",
        dim1: fakeDim1({ valid: true, availableModels: ["m-lite", "m-pro"] }),
      }),
    });
    await service.testKeyValidity("key_codex_fast_01"); // 落 probeResults[openai-proxy]
    const after = service.setGroupProbeKey("openai-proxy");

    expect(after.groupWatch["openai-proxy"].probeModel).toBe("m-lite"); // 列表第一项（003 轻量项）
    expect(after.groupWatch["openai-proxy"].probeKeyId).toBe("key_codex_fast_01");
  });

  it("a group with no candidate keys → probeKeyId undefined (caller marks unprobeable, no createToken)", () => {
    const service = createService();
    // mock 5 组各有 key；构造一个无 key 组——用一个不存在于任何 key.groupId 的 groupId。
    const after = service.setGroupProbeKey("empty-group");
    expect(after.groupWatch["empty-group"].probeKeyId).toBeUndefined();
    expect(after.groupWatch["empty-group"].probeModel).toBeUndefined();
  });

  it("explicit probeKeyId is projected as currentConfig → 003 reuse-preferred (already-attached key reused)", () => {
    const service = createService();
    service.switchGroup("key_research_limit", "claude-prod"); // claude-prod: main + research_limit
    // 显式传 key_research_limit（仍挂该组）→ 003 复用优先，即便 main 字典序更小。
    const after = service.setGroupProbeKey("claude-prod", "key_research_limit");
    expect(after.groupWatch["claude-prod"].probeKeyId).toBe("key_research_limit");
  });

  it("default-inits the entry and broadcasts once", () => {
    const service = createService();
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });
    const after = service.setGroupProbeKey("openai-proxy");
    expect(after.groupWatch["openai-proxy"]).toMatchObject({ groupId: "openai-proxy", watched: false });
    expect(broadcasts).toBe(1);
  });
});

describe("DeployToolStateService · watchedGroupIds / isDedicatedProbe selector (change 006 · TODO-S5 / AC-2/AC-8)", () => {
  it("watchedGroupIds returns only watched groups, derived from single source (no另存 field)", () => {
    // 用 mock 分组目录里真实存在的组 id（fix 2026-06-12 幽灵关注：派生与 state.groups 求交集，
    // 不存在的组 id 被排除——见「★幽灵关注排除」用例）。
    const service = createService();
    service.toggleGroupWatch("claude-prod", true);
    service.toggleGroupWatch("openai-proxy", false);
    service.toggleGroupWatch("fallback", true);

    expect(service.watchedGroupIds().sort()).toEqual(["claude-prod", "fallback"]);
  });

  it("watchedGroupIds tracks the single source: untoggling a group removes it (no stale另存)", () => {
    const service = createService();
    service.toggleGroupWatch("claude-prod", true);
    expect(service.watchedGroupIds()).toEqual(["claude-prod"]);
    // 取消关注 → 派生随真源变（无另存 watchedGroupIds 字段需同步）。
    service.toggleGroupWatch("claude-prod", false);
    expect(service.watchedGroupIds()).toEqual([]);
  });

  it("isDedicatedProbe true for a group's probeKeyId, false otherwise, false for empty (AC-8)", () => {
    const service = createService();
    // openai-proxy 组探针 = key_codex_fast_01（唯一候选）。
    expect(service.isDedicatedProbe("key_codex_fast_01")).toBe(false); // 尚未设
    service.setGroupProbeKey("openai-proxy");
    expect(service.isDedicatedProbe("key_codex_fast_01")).toBe(true);
    expect(service.isDedicatedProbe("key_claude_prod_main")).toBe(false);
  });

  it("isDedicatedProbe is false on a fresh service (empty groupWatch)", () => {
    expect(createService().isDedicatedProbe("any-token")).toBe(false);
  });
});

describe("DeployToolStateService · ★ 分组关注与 key.watched 并存不破现有 (change 006 · TODO-G1 / AC-5)", () => {
  it("toggleGroupWatch does NOT touch key.watched / enabledTokenIds", () => {
    const service = createService();
    const keyBefore = service.getSnapshot().keys.find((k) => k.id === "key_codex_fast_01");
    const enabledBefore = service.getSnapshot().watch.enabledTokenIds;

    const after = service.toggleGroupWatch("openai-proxy", true);

    // key 级关注通道零改：key_codex_fast_01.watched 不变、enabledTokenIds 不变。
    expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.watched).toBe(keyBefore?.watched);
    expect(after.watch.enabledTokenIds).toEqual(enabledBefore);
  });

  it("toggleWatch (key-level) does NOT touch groupWatch", () => {
    const service = createService();
    service.toggleGroupWatch("g1", true); // 先有一个 groupWatch 条目
    const groupWatchBefore = service.getSnapshot().groupWatch;

    service.toggleWatch("key_research_limit", true);

    // 分组关注通道零改：groupWatch 不被 key 级 toggleWatch 改写。
    expect(service.getSnapshot().groupWatch).toEqual(groupWatchBefore);
  });

  it("Overview key-watch read面 (keys.filter watched) unchanged after groupWatch ops (零回归)", () => {
    const service = createService();
    const watchedKeysBefore = service.getSnapshot().keys.filter((k) => k.watched).map((k) => k.id);

    service.toggleGroupWatch("openai-proxy", true);
    service.setGroupProbeKey("openai-proxy");

    const watchedKeysAfter = service.getSnapshot().keys.filter((k) => k.watched).map((k) => k.id);
    expect(watchedKeysAfter).toEqual(watchedKeysBefore);
  });
});

describe("DeployToolStateService · ★ 零定时器 / 零自动探测 (change 006 · TODO-G2 / AC-7)", () => {
  it("group-watch intents create NO timers and call NO relay/probe primitive", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const probeClient = makeFakeProbeClient();
    const probeConnectivity = vi.fn<ProbeConnectivityFn>(async () => fakeProbeResult());
    const service = createService({
      createProbeClient: () => probeClient,
      probeConnectivity,
    });

    // 跑全部三 intent + 两 selector（含 setGroupProbeKey 内调 003 求解纯函数）。
    service.toggleGroupWatch("openai-proxy", true);
    service.updateGroupWatchConfig("openai-proxy", { probeModel: "gpt-4.1-mini" });
    service.setGroupProbeKey("openai-proxy");
    service.watchedGroupIds();
    service.isDedicatedProbe("key_codex_fast_01");

    // 零定时器：三 intent + selector 不新建 setTimeout/setInterval（定时器只属 startMonitorScheduler）。
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    // 零自动探测：intent 本身不触发任何 relay / 探测原语（自动探测只由调度回路驱动）。
    expect(probeConnectivity).not.toHaveBeenCalled();
    expect(probeClient.testKeyValidity).not.toHaveBeenCalled();
    expect(probeClient.testGroupConnectivity).not.toHaveBeenCalled();

    setTimeoutSpy.mockRestore();
    setIntervalSpy.mockRestore();
  });

  it("storing probe config does NOT immediately drive any probe (配置变更本身零探测)", () => {
    const { service, probeConnectivity, probeClient } = createProbeWiredService();
    service.toggleGroupWatch("openai-proxy", true);
    service.updateGroupWatchConfig("openai-proxy", { probeModel: "gpt-4.1-mini" });

    // 配置只是数据存入 groupWatch——探测只由调度回路按全局 probeIntervalMs 节奏驱动（010/012）。
    expect(service.getSnapshot().groupWatch["openai-proxy"].probeModel).toBe("gpt-4.1-mini");
    expect(probeConnectivity).not.toHaveBeenCalled();
    expect(probeClient.testKeyValidity).not.toHaveBeenCalled();
  });
});

describe("DeployToolStateService · groupWatch 确定性 + 落盘零明文 (change 006 · TODO-G2/P3 / AC-4/Persist-3)", () => {
  it("replaying the same intent sequence yields field-equal groupWatch + event ids (AC-4)", () => {
    const run = () => {
      const service = createService({ idGen: fixedIdGen() });
      service.toggleGroupWatch("g1", true);
      service.updateGroupWatchConfig("g1", { probeModel: "m-lite" });
      service.setGroupProbeKey("openai-proxy");
      const snap = service.getSnapshot();
      return { groupWatch: snap.groupWatch, eventIds: snap.events.map((e) => e.id) };
    };
    expect(run()).toEqual(run());
  });

  it("persisted groupWatch subtree has zero plaintext sentinels; probeKeyId is a token id (AC-Persist-3)", async () => {
    const settingsStore = createInMemorySettingsStore();
    const service = createService({ settingsStore });
    service.toggleGroupWatch("openai-proxy", true);
    service.setGroupProbeKey("openai-proxy"); // probeKeyId = key_codex_fast_01（token id）
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(settingsStore.saved?.groupWatch).toBeDefined();
    const serialized = JSON.stringify(settingsStore.saved?.groupWatch);
    // groupWatch 子树零明文哨兵（Bearer …/sk-…）。
    expect(serialized).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
    // probeKeyId 是 token id 形态（mock key id 形如 key_codex_fast_01，非裸 token / 非 secretRef）。
    expect(settingsStore.saved?.groupWatch?.["openai-proxy"].probeKeyId).toBe("key_codex_fast_01");
  });
});

// ===========================================================================
// change 007-persist-check-results — 检测结果跨重启持久化（runtime-cache 接线）。
// 契约：探测/刷新写出口落 runtime-cache（独立文件/队列/断言，与 settings 完全解耦）；
//   restoreFromStore 内恢复（probeResults/ratioHistory 灌 state、keyHealth 暂存 overlay、同一次 emit）；
//   per-key health 三级规则（live 既有真值保留 → overlay → 占位；闸读归并前 dataSource，P1-2）；
//   keyHealth 仅 live + 非全-unknown 提取（mock 占位健康绝不入缓存）；fail-closed 零明文；容错不崩。
// 全用注入内存缓存端口 + 既有 fake 探针/读快照夹具，零真实端点 / 零额度消耗。
// ===========================================================================

/** change 007 夹具：缓存切片（seed 注入「重启前已落盘」场景）。 */
const fakeRuntimeCacheSlice = (
  over: Partial<PersistedRuntimeCache> = {},
): PersistedRuntimeCache => ({
  version: RUNTIME_CACHE_VERSION,
  savedAt: "2026-06-04T08:00:00.000Z",
  probeResults: {},
  keyHealth: {},
  ratioHistory: {},
  ...over,
});

/**
 * change 007 夹具：缓存里的 per-key 两维健康（overlay 场景）。状态取 `quota_exceeded`/`ok` 并带
 * 早于 fixedNow 的 checkedAt——与 mock 占位（valid/timeout）和读快照占位（unknown）都可区分，
 * 据此能分辨「套 overlay」vs「误继承 mock」vs「占位」。message 用 groupMonitor 真实形态（零误杀）。
 */
const fakeCachedHealth = (tokenId: string): TokenHealth => ({
  keyValidity: {
    dimension: "key-validity",
    tokenId,
    status: "quota_exceeded",
    checkedAt: "2026-06-04T08:00:00.000Z",
    latencyMs: 12,
    message: "探针 key 无效（quota），未继续检测分组真实请求。",
  },
  groupRequest: {
    dimension: "group-real-request",
    tokenId,
    groupId: "claude-prod",
    status: "ok",
    checkedAt: "2026-06-04T08:00:00.000Z",
    latencyMs: 34,
    model: "gpt-4.1-mini",
    message: "分组连通正常（HTTP 200，34ms）。",
  },
});

/** change 007 夹具：合法 settings 切片 seed（验证 settings 恢复不被缓存故障连坐）。 */
const fakeSettingsSeed = (): PersistedSettings => ({
  version: PERSISTED_SETTINGS_VERSION,
  server: {
    id: "local-deploy-newapi",
    displayName: "Restored",
    baseUrl: "https://restored.example.com",
    userId: "user_42",
    accessTokenRef: "secure:deploy-newapi/access-token",
  },
  theme: "light",
  language: "zh",
  quotaThresholds: { redUsd: 2, yellowUsd: 10 },
  clientPaths: { claude: "/restored/claude.json", codex: "/restored/codex.toml" },
  autoStart: true,
});

describe("DeployToolStateService · 探测/刷新写出口落缓存 (change 007 · TODO-S2)", () => {
  it("testKeyValidity persists probeResults via the dim1 backfill outlet (AC-1 写入面)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({ overrides: { runtimeCacheStore: cacheStore } });

    await service.testKeyValidity("key_codex_fast_01");
    await service.flushRuntimeCache();

    expect(cacheStore.saved?.probeResults["openai-proxy"].attribution).toBe("healthy");
    expect(cacheStore.saved?.version).toBe(RUNTIME_CACHE_VERSION);
    expect(cacheStore.saved?.savedAt).toBe(fixedNow.toISOString());
  });

  it("testGroupConnectivity / testGroupProbe persist via the shared writeGroupConnectivityResult outlet (P2-2)", async () => {
    const storeA = createInMemoryRuntimeCacheStore();
    const a = createProbeWiredService({ overrides: { runtimeCacheStore: storeA } });
    await a.service.testGroupConnectivity("key_codex_fast_01");
    await a.service.flushRuntimeCache();
    expect(storeA.saved?.probeResults["openai-proxy"]).toBeDefined();

    const storeB = createInMemoryRuntimeCacheStore();
    const b = createProbeWiredService({ overrides: { runtimeCacheStore: storeB } });
    await b.service.testGroupProbe("openai-proxy");
    await b.service.flushRuntimeCache();
    expect(storeB.saved?.probeResults["openai-proxy"]).toBeDefined();
  });

  it("testWatchedGroupConnectivity (批量) persists every probed group through the serial queue (P2-2 背压)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({ overrides: { runtimeCacheStore: cacheStore } });
    // change 008 改源后批量目标 = groupWatch 关注分组；写点仍挂 writeGroupConnectivityResult 共享出口
    // （007 runtime-cache 落盘写点回归，change 008 §6.1 钉名断言）。
    service.toggleGroupWatch("claude-prod", true);
    service.toggleGroupWatch("openai-proxy", true);
    service.toggleGroupWatch("fallback", true);

    await service.testWatchedGroupConnectivity();
    await service.flushRuntimeCache();

    // 最终落盘内容覆盖全部三个关注组（合并背压下中间可少写，终态必须齐全）。
    expect(Object.keys(cacheStore.saved?.probeResults ?? {}).sort()).toEqual([
      "claude-prod",
      "fallback",
      "openai-proxy",
    ]);
  });

  it("applyReadSnapshot (refresh outlet) persists captured ratioHistory (AC-4 写入面)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createRatioWiredService(
      [fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1.5 })] })],
      { runtimeCacheStore: cacheStore },
    );

    await service.loadFromServer();
    await service.flushRuntimeCache();

    expect(cacheStore.saved?.ratioHistory.vip).toHaveLength(1);
    expect(cacheStore.saved?.ratioHistory.vip[0]).toMatchObject({ groupId: "vip", ratio: 1.5 });
  });
});

describe("DeployToolStateService · 跨重启恢复 (change 007 · TODO-S3 / AC-1/AC-4)", () => {
  it("AC-1: probeResults survive a restart — restored field-equal incl. checkedAt/attribution/message", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const first = createProbeWiredService({ overrides: { runtimeCacheStore: cacheStore } });
    await first.service.testGroupConnectivity("key_codex_fast_01");
    await first.service.flushRuntimeCache();
    const persisted = cacheStore.saved?.probeResults["openai-proxy"];
    expect(persisted).toBeDefined();

    // 以同一缓存端口构造「重启后」新实例 → restoreFromStore 恢复。
    const second = createService({ runtimeCacheStore: cacheStore });
    await second.restoreFromStore();
    const restored = second.getSnapshot().probeResults["openai-proxy"];

    // 逐字段一致（AC-1）；带原 checkedAt 真值、不冒充新鲜。
    expect(restored).toEqual(persisted);
    expect(restored.checkedAt).toBe(fixedNow.toISOString());
    expect(restored.attribution).toBe("healthy");
    expect(restored.message).toBe("分组连通正常（HTTP 200，34ms）。");
  });

  it("AC-4: restored ratioHistory tail is the baseline for the first post-restart ratio-change", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore(
      fakeRuntimeCacheSlice({
        ratioHistory: {
          vip: [{ groupId: "vip", ratio: 2, capturedAt: "2026-06-04T08:00:00.000Z" }],
        },
      }),
    );
    const { service } = createRatioWiredService(
      [fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 3 })] })],
      { runtimeCacheStore: cacheStore },
    );

    await service.restoreFromStore();
    expect(service.getSnapshot().ratioHistory.vip.map((s) => s.ratio)).toEqual([2]); // 恢复末项=基准

    const after = await service.refresh();

    // 历史 append（…2,3〕且产出 ratio-change（up，old 2 → new 3）——「关机期间被改贵」重启即可见。
    expect(after.ratioHistory.vip.map((s) => s.ratio)).toEqual([2, 3]);
    expect(after.ratioEvents).toHaveLength(1);
    expect(after.ratioEvents[0]).toMatchObject({ direction: "up", oldRatio: 2, newRatio: 3, magnitudePct: 50 });
  });

  it("restores settings + cache with ONE single emit, not touching App orchestration (change-review P2-4)", async () => {
    const settingsStore = createInMemorySettingsStore(fakeSettingsSeed());
    const cacheStore = createInMemoryRuntimeCacheStore(
      fakeRuntimeCacheSlice({ probeResults: { vip: fakeProbeResult({ groupId: "vip" }) } }),
    );
    const service = createService({ settingsStore, runtimeCacheStore: cacheStore });
    let broadcasts = 0;
    service.subscribe(() => {
      broadcasts += 1;
    });

    const result = await service.restoreFromStore();

    expect(result.restored).toBe(true);
    expect(service.getSnapshot().server.baseUrl).toBe("https://restored.example.com");
    expect(service.getSnapshot().probeResults.vip).toBeDefined();
    // settings + 缓存共用同一次 emit（不是两次）。
    expect(broadcasts).toBe(1);
  });

  it("cache-only restore (no settings) still infuses state and emits once; first run stays silent", async () => {
    const cacheOnly = createService({
      settingsStore: createInMemorySettingsStore(),
      runtimeCacheStore: createInMemoryRuntimeCacheStore(
        fakeRuntimeCacheSlice({ probeResults: { vip: fakeProbeResult({ groupId: "vip" }) } }),
      ),
    });
    let cacheOnlyBroadcasts = 0;
    cacheOnly.subscribe(() => {
      cacheOnlyBroadcasts += 1;
    });
    const cacheOnlyResult = await cacheOnly.restoreFromStore();
    expect(cacheOnlyResult.restored).toBe(false); // settings 维持首启语义
    expect(cacheOnly.getSnapshot().probeResults.vip).toBeDefined();
    expect(cacheOnlyBroadcasts).toBe(1);

    // 首启（无 settings、无缓存）→ 不改 state、不广播（保持既有行为，零回归）。
    const firstRun = createService({
      settingsStore: createInMemorySettingsStore(),
      runtimeCacheStore: createInMemoryRuntimeCacheStore(),
    });
    let firstRunBroadcasts = 0;
    firstRun.subscribe(() => {
      firstRunBroadcasts += 1;
    });
    const firstRunResult = await firstRun.restoreFromStore();
    expect(firstRunResult.restored).toBe(false);
    expect(firstRunBroadcasts).toBe(0);
    expect(firstRun.getSnapshot().probeResults).toEqual({});
  });
});

describe("DeployToolStateService · per-key health 保留/overlay 三级规则 (change 007 · TODO-S3 / AC-2/AC-3/AC-10)", () => {
  it("AC-2: a live refresh no longer wipes probed per-key health back to unknown (现状缺陷修复)", async () => {
    // 前置：已处于 live 态（与 AC-3 的「重启后首次 live 走 overlay」是两条不同路径）。
    const { service } = createProbeWiredService({
      overrides: { loadReadSnapshot: vi.fn<LoadReadSnapshotFn>(async () => fakeSnapshot()) },
    });
    await service.loadFromServer(); // mock→live：keys = fakeSnapshot 两把、health 占位 unknown

    await service.testKeyValidity("key_claude_prod_main"); // 探测得 valid（checkedAt=fixedNow）
    const probed = service
      .getSnapshot()
      .keys.find((k) => k.id === "key_claude_prod_main")?.health.keyValidity;
    expect(probed?.status).toBe("valid");

    const after = await service.refresh(); // 再次成功回灌
    const key = after.keys.find((k) => k.id === "key_claude_prod_main");

    // 既有真值按 id 保留（status=valid、checkedAt=T），不被读快照 unknown 占位替换。
    expect(key?.health.keyValidity.status).toBe("valid");
    expect(key?.health.keyValidity.checkedAt).toBe(fixedNow.toISOString());
    expect(key?.health.keyValidity.status).not.toBe("unknown");
  });

  it("AC-3: the first live merge after a restart applies the restored keyHealth overlay by tokenId", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore(
      fakeRuntimeCacheSlice({
        keyHealth: { key_claude_prod_main: fakeCachedHealth("key_claude_prod_main") },
      }),
    );
    const { service } = createWiredService(fakeSnapshot(), { runtimeCacheStore: cacheStore });
    await service.restoreFromStore();

    const after = await service.loadFromServer(); // 重启后首次 live 归并

    const cached = after.keys.find((k) => k.id === "key_claude_prod_main");
    // 缓存条目按 tokenId 套用（带原 checkedAt，不冒充新鲜）。
    expect(cached?.health).toEqual(fakeCachedHealth("key_claude_prod_main"));
    expect(cached?.health.keyValidity.checkedAt).toBe("2026-06-04T08:00:00.000Z");
    // 不在缓存中的 key → unknown 占位（不伪造）。
    const uncached = after.keys.find((k) => k.id === "key_live_extra");
    expect(uncached?.health.keyValidity.status).toBe("unknown");
    expect(uncached?.health.groupRequest.status).toBe("unknown");
  });

  it("AC-3 幂等: the overlay keeps applying on subsequent merges via the live-preserve gate (不被第二次刷新冲掉)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore(
      fakeRuntimeCacheSlice({
        keyHealth: { key_claude_prod_main: fakeCachedHealth("key_claude_prod_main") },
      }),
    );
    const { service } = createWiredService(fakeSnapshot(), { runtimeCacheStore: cacheStore });
    await service.restoreFromStore();
    await service.loadFromServer(); // 首次 live：套 overlay
    const after = await service.refresh(); // 第二次：live 保留闸接管

    expect(after.keys.find((k) => k.id === "key_claude_prod_main")?.health).toEqual(
      fakeCachedHealth("key_claude_prod_main"),
    );
  });

  it("AC-10: mock placeholder health is NOT carried through the mock→live switch (保留闸读归并前 dataSource, P1-2)", async () => {
    // mock 初值 key_codex_fast_01 带 mock 占位 health（valid/timeout）；live 快照含同 id key。
    const snapshot = fakeSnapshot({ keys: [fakeReadKey("key_codex_fast_01")] });

    // 无缓存 overlay → unknown 占位（不继承 mock）。
    const { service } = createWiredService(snapshot);
    const mockBefore = service.getSnapshot().keys.find((k) => k.id === "key_codex_fast_01");
    expect(mockBefore?.health.keyValidity.status).toBe("valid"); // mock 占位真值前提
    expect(mockBefore?.health.groupRequest.status).toBe("timeout");

    const after = await service.loadFromServer();
    const key = after.keys.find((k) => k.id === "key_codex_fast_01");
    expect(key?.health.keyValidity.status).toBe("unknown");
    expect(key?.health.groupRequest.status).toBe("unknown");

    // 有缓存 overlay → 走 overlay（仍不继承 mock）。
    const cacheStore = createInMemoryRuntimeCacheStore(
      fakeRuntimeCacheSlice({ keyHealth: { key_codex_fast_01: fakeCachedHealth("key_codex_fast_01") } }),
    );
    const overlayWired = createWiredService(snapshot, { runtimeCacheStore: cacheStore });
    await overlayWired.service.restoreFromStore();
    const overlayAfter = await overlayWired.service.loadFromServer();
    const overlayKey = overlayAfter.keys.find((k) => k.id === "key_codex_fast_01");
    expect(overlayKey?.health.keyValidity.status).toBe("quota_exceeded"); // overlay 值
    expect(overlayKey?.health.groupRequest.status).toBe("ok"); // overlay 值（非 mock timeout）
  });

  it("AC-9: keyHealth extraction is empty while dataSource is mock (mock 占位健康绝不持久化)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({ overrides: { runtimeCacheStore: cacheStore } });

    await service.testKeyValidity("key_codex_fast_01"); // 未 live 回灌（dataSource 仍 mock 初值）
    await service.flushRuntimeCache();

    expect(cacheStore.saved?.keyHealth).toEqual({});
    // probeResults 是真实 intent 产物、与读快照 dataSource 无关 → 照存。
    expect(cacheStore.saved?.probeResults["openai-proxy"]).toBeDefined();
  });

  it("persists live keyHealth after probing in a live state (提取闸正向)", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({
      overrides: {
        loadReadSnapshot: vi.fn<LoadReadSnapshotFn>(async () => fakeSnapshot()),
        runtimeCacheStore: cacheStore,
      },
    });
    await service.loadFromServer(); // live
    await service.testKeyValidity("key_claude_prod_main");
    await service.flushRuntimeCache();

    expect(cacheStore.saved?.keyHealth.key_claude_prod_main?.keyValidity.status).toBe("valid");
    // 未探测的 live key（两维全 unknown）不入缓存。
    expect(cacheStore.saved?.keyHealth.key_live_extra).toBeUndefined();
  });
});

describe("DeployToolStateService · 零明文 + 解耦容错 (change 007 · TODO-S2 / AC-5/AC-6/AC-7/AC-8)", () => {
  it("AC-5: persisted cache content never contains the probe plaintext or Bearer/sk- sentinels", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({ overrides: { runtimeCacheStore: cacheStore } });

    await service.testGroupConnectivity("key_codex_fast_01"); // PROBE_PLAINTEXT 流经探测路径
    await service.flushRuntimeCache();

    expect(cacheStore.saved).not.toBeNull();
    const serialized = JSON.stringify(cacheStore.saved);
    expect(serialized).not.toContain(PROBE_PLAINTEXT);
    expect(serialized).not.toMatch(/Bearer\s+\S|sk-[A-Za-z0-9]/);
  });

  it("AC-5 fail-closed: a poisoned state aborts ONLY the cache write; settings persistence is untouched", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const cacheStore = createInMemoryRuntimeCacheStore();
      const settingsStore = createInMemorySettingsStore();
      // 恶意 state：probeResults message 携带明文哨兵（防御纵深演练——正常路径产不出这种内容）。
      const poisoned = {
        ...createMockDeployNewApiState(),
        probeResults: { vip: fakeProbeResult({ groupId: "vip", message: `leak Bearer ${PROBE_PLAINTEXT}` }) },
      };
      const { service } = createWiredService(fakeSnapshot(), {
        initialState: poisoned,
        runtimeCacheStore: cacheStore,
        settingsStore,
      });

      await service.loadFromServer(); // 刷新写点触发缓存落盘 → 断言抛 → 丢弃该次
      await service.flushRuntimeCache();

      expect(cacheStore.saved).toBeNull(); // 该次不落盘（fail-closed）
      expect(warnSpy).toHaveBeenCalled(); // 记日志、不抛给意图调用方

      // settings 路径不受影响（两文件、两队列、两断言解耦）。
      service.updateServerProfile({ displayName: "still-works" });
      await service.flushSettings();
      expect(settingsStore.saved?.server.displayName).toBe("still-works");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("AC-6: a corrupt / future-version cache restores to empty defaults without touching settings restore", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const seed of ["corrupted-garbage", fakeRuntimeCacheSlice({ version: RUNTIME_CACHE_VERSION + 1 })]) {
        const service = createService({
          settingsStore: createInMemorySettingsStore(fakeSettingsSeed()),
          runtimeCacheStore: createInMemoryRuntimeCacheStore(seed),
        });
        const result = await service.restoreFromStore();

        expect(result.restored).toBe(true); // settings 恢复不被缓存损坏连坐
        expect(service.getSnapshot().server.baseUrl).toBe("https://restored.example.com");
        expect(service.getSnapshot().probeResults).toEqual({}); // 缓存走空默认、不崩、不伪造
        expect(service.getSnapshot().ratioHistory).toEqual({});
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("AC-6: a throwing cache load() does not break startup restore", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const throwingPort: RuntimeCachePort = {
        load: async () => {
          throw new Error("cache store unavailable");
        },
        save: async () => {},
      };
      const service = createService({
        settingsStore: createInMemorySettingsStore(fakeSettingsSeed()),
        runtimeCacheStore: throwingPort,
      });
      const result = await service.restoreFromStore();

      expect(result.restored).toBe(true);
      expect(service.getSnapshot().probeResults).toEqual({});
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("AC-7: a permanently failing cache save never blocks intents or subsequent settings persistence", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failingCachePort: RuntimeCachePort = {
        load: async () => null,
        save: async () => {
          throw new Error("disk full");
        },
      };
      const settingsStore = createInMemorySettingsStore();
      const { service } = createProbeWiredService({
        overrides: { runtimeCacheStore: failingCachePort, settingsStore },
      });

      // UI 意图正常完成（落盘失败不抛给调用方）。
      const after = await service.testKeyValidity("key_codex_fast_01");
      expect(after.keys.find((k) => k.id === "key_codex_fast_01")?.health.keyValidity.status).toBe("valid");
      await expect(service.flushRuntimeCache()).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled(); // 记日志

      // 后续 settings 落盘正常。
      service.updateServerProfile({ displayName: "still-works" });
      await service.flushSettings();
      expect(settingsStore.saved?.server.displayName).toBe("still-works");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("a failing settings save does not block the runtime cache queue (两队列互不阻塞·反向)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failingSettings: SettingsStorePort = {
        load: async () => null,
        save: async () => {
          throw new Error("settings store down");
        },
      };
      const cacheStore = createInMemoryRuntimeCacheStore();
      const { service } = createProbeWiredService({
        overrides: { settingsStore: failingSettings, runtimeCacheStore: cacheStore },
      });

      service.updateServerProfile({ displayName: "x" }); // settings 落盘失败（warn）
      await service.flushSettings();
      await service.testKeyValidity("key_codex_fast_01");
      await service.flushRuntimeCache();

      expect(cacheStore.saved?.probeResults["openai-proxy"]).toBeDefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("AC-8: the persisted cache carries ONLY the three subtrees — no runtime-only fields", async () => {
    const cacheStore = createInMemoryRuntimeCacheStore();
    const { service } = createProbeWiredService({
      overrides: {
        loadReadSnapshot: vi.fn<LoadReadSnapshotFn>(async () =>
          fakeSnapshot({ groups: [fakeGroup("vip", { ratio: 1.5 })] }),
        ),
        runtimeCacheStore: cacheStore,
      },
    });
    await service.loadFromServer();
    await service.testKeyValidity("key_claude_prod_main");
    await service.flushRuntimeCache();

    const serialized = JSON.stringify(cacheStore.saved);
    expect(serialized).toContain('"probeResults"');
    expect(serialized).toContain('"keyHealth"');
    expect(serialized).toContain('"ratioHistory"');
    expect(serialized).not.toContain('"ratioEvents"');
    expect(serialized).not.toContain('"events"');
    expect(serialized).not.toContain('"balance"');
    expect(serialized).not.toContain('"spend"');
    expect(serialized).not.toContain('"loadState"');
    expect(serialized).not.toContain('"backups"');
  });
});

// ===========================================================================
// 监控调度回路（slice D 落地 · brainstorm 2026-06-12 决策；010 节奏简化修订）。
// 契约：① 总闸——paused 时零自动请求；② 连接未配置时零自动请求（零事件噪音）；③ 首轮只基线、
//   不启动即爆发（启动期零额度消耗）；④ 额度/密钥/倍率读快照按**固定 30s**（QUOTA_REFRESH_INTERVAL_MS）
//   到期触发；⑤ 自动探测只探已关注分组（012 后关注即探测，无 per-group 启停）、按**全局** watch.probeIntervalMs 统一节奏；
//   ⑥ 手动 intents 不受调度器影响（cycle 直调替身，不触真实定时器/后端，注入 now() 全确定性）。
// ===========================================================================

describe("DeployToolStateService · 监控调度回路 (slice D · brainstorm 2026-06-12 / 010 节奏简化)", () => {
  /** 可推进时钟 + 探测/读快照全替身的调度夹具（直调 runSchedulerCycle，零真实定时器/后端/额度）。
   *  loadReadSnapshot 替身返回**含 openai-proxy 组 + 其探针 key** 的快照——自动刷新（固定 30s，
   *  常与探测同轮触发）回灌后探测目标不丢，探测路径保持真实（不退化 unprobeable）。 */
  const createSchedulerWiredService = (opts: { initialStateMutate?: (state: ReturnType<typeof createMockDeployNewApiState>) => void } = {}) => {
    let nowMs = new Date("2026-06-12T08:00:00.000Z").getTime();
    const advance = (ms: number) => {
      nowMs += ms;
    };
    const initialState = createMockDeployNewApiState();
    opts.initialStateMutate?.(initialState);
    const loadReadSnapshot = vi.fn<LoadReadSnapshotFn>(async () =>
      fakeSnapshot({
        keys: [fakeReadKey("key_codex_fast_01", { groupId: "openai-proxy", modelLimits: ["gpt-4.1-mini"] })],
        groups: [fakeGroup("openai-proxy", { models: ["gpt-4.1-mini"] })],
      }),
    );
    const probeClient = makeFakeProbeClient();
    const probeConnectivity = vi.fn<ProbeConnectivityFn>(async () => fakeProbeResult());
    const service = createService({
      initialState,
      now: () => new Date(nowMs),
      resolveSecret: fakeResolver,
      loadReadSnapshot,
      resolveProbeKey: vi.fn<ResolveProbeKeyFn>(async () => PROBE_PLAINTEXT),
      createProbeClient: vi.fn<CreateProbeClientFn>(() => probeClient),
      probeConnectivity,
    });
    return { service, advance, loadReadSnapshot, probeConnectivity };
  };

  it("③ 首轮只基线：未经 start 直调 cycle 也不立即爆发（零读快照、零探测）", async () => {
    const { service, loadReadSnapshot, probeConnectivity } = createSchedulerWiredService();
    service.toggleGroupWatch("openai-proxy", true); // 即便已有关注分组，首轮也只基线。
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).not.toHaveBeenCalled();
    expect(probeConnectivity).not.toHaveBeenCalled();
  });

  it("④ 额度读快照到期触发：基线后推进固定 30s → loadFromServer 恰一次；未到期不重复", async () => {
    const { service, advance, loadReadSnapshot } = createSchedulerWiredService();
    await service.runSchedulerCycle(); // 基线
    advance(29_000);
    await service.runSchedulerCycle(); // 未到 30s → 不触发
    expect(loadReadSnapshot).not.toHaveBeenCalled();
    advance(1_001);
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
    await service.runSchedulerCycle(); // 未推进 → 未到期
    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
    advance(30_001);
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).toHaveBeenCalledTimes(2);
  });

  it("① paused 总闸：暂停时推进再久也零自动请求；恢复后基线 → 到期恢复触发", async () => {
    const { service, advance, loadReadSnapshot } = createSchedulerWiredService();
    service.pauseMonitor(true);
    advance(3_600_000);
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).not.toHaveBeenCalled();

    service.pauseMonitor(false);
    await service.runSchedulerCycle(); // 恢复后首轮 = 基线
    expect(loadReadSnapshot).not.toHaveBeenCalled();
    advance(60_001);
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).toHaveBeenCalledTimes(1);
  });

  it("② 连接未配置（baseUrl 空）：零自动请求、零事件噪音", async () => {
    const { service, advance, loadReadSnapshot } = createSchedulerWiredService({
      initialStateMutate: (state) => {
        state.server = { ...state.server, baseUrl: "" };
      },
    });
    const eventsBefore = service.getSnapshot().events.length;
    await service.runSchedulerCycle();
    advance(3_600_000);
    await service.runSchedulerCycle();
    expect(loadReadSnapshot).not.toHaveBeenCalled();
    expect(service.getSnapshot().events.length).toBe(eventsBefore);
  });

  it("⑤ 自动探测只探已关注分组：基线后按全局缺省 60s 节奏触发，未关注/幽灵组零探测", async () => {
    const { service, advance, probeConnectivity } = createSchedulerWiredService();
    service.toggleGroupWatch("openai-proxy", true);
    service.toggleGroupWatch("ghost-legacy-group", true); // 幽灵关注（组不存在）→ 绝不入自动探测

    await service.runSchedulerCycle(); // 首见基线
    expect(probeConnectivity).not.toHaveBeenCalled();

    advance(60_001); // 额度刷新（30s）也会同轮触发——夹具快照保留探测目标，互不干扰。
    await service.runSchedulerCycle();
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    // 只探已关注组（探针 = 该组挂的 key），未关注组绝不入自动探测。
    expect(probeConnectivity.mock.calls[0][0]).toMatchObject({ groupId: "openai-proxy" });

    advance(30_000); // 未到下一期（探测 60s；额度刷新照常自走）
    await service.runSchedulerCycle();
    expect(probeConnectivity).toHaveBeenCalledTimes(1);

    advance(30_001);
    await service.runSchedulerCycle();
    expect(probeConnectivity).toHaveBeenCalledTimes(2);
  });

  // 012 启停收口：per-group probeEnabled 退场——「已关注但停用探测」第三态消除（关注即探测），
  // 原「probeEnabled=false 跳过」用例随契约删除；取消关注 → 不探测由「⑤ 只探已关注分组」用例守护。

  it("⑤ 全局 probeIntervalMs 节奏被尊重（120s 配置 → 60s 不触发、120s 触发）（010 全局频率）", async () => {
    const { service, advance, probeConnectivity } = createSchedulerWiredService();
    service.toggleGroupWatch("openai-proxy", true);
    service.updateWatchConfig({ probeIntervalMs: 120_000 });

    await service.runSchedulerCycle(); // 基线
    advance(60_001);
    await service.runSchedulerCycle();
    expect(probeConnectivity).not.toHaveBeenCalled();

    advance(60_000); // 累计 ≥120s
    await service.runSchedulerCycle();
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
  });
});
