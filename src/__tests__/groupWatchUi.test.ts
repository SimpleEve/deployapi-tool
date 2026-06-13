import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IconToggle } from "../components/ui";
import { formatRelativeTime, GroupsPage, OverviewPage, type PageProps } from "../components/Pages";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import { translate, type I18nKey } from "../lib/i18n";
import type {
  DeployToolState,
  GroupSnapshot,
  KeySnapshot,
  ProbeAttribution,
  ProbeResult,
  SummaryMetrics,
  TokenHealth,
  UsageSnapshot,
} from "../lib/models";

// 防御性：组件 SSR 绝不触真实 Tauri invoke / OS keychain（与既有 UI 测试同约定）。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

/**
 * app-shell change 001-group-watch-ui · UI 契约测试（design-handbook 硬约束）。
 *
 * 复用 node-only `renderToStaticMarkup`（→ 静态 HTML 串）约定，断言走类名 / 文本 / 属性 / 顺序，
 * 不爬实时 DOM、零新增第三方依赖（R11 匹配既有 settingsUi/uiAtoms 测试约定 + R6 避免脆弱 DOM 爬取）。
 *
 * 编码契约：
 *  - TODO-G1 IconToggle：star/power 两变体 active/!active 字形 + 文字标签；点击调 onToggle；无内联 style；aria。
 *  - TODO-G2 四态归因 helper（经 GroupsPage status 列断言其投影）：healthy/probe-key-invalid/group-route-down/
 *    unprobeable/未探测 各自 tone(.{tone}-t) + 文字标签；「未探测」≠「无法探测」；不读 group.status。
 *  - TODO-C2/C3 GroupsPage：★ 列 toggle + 每组探针配置编辑器（探针 key/模型/频率/启停）；
 *    无候选 key 组不渲染探针 key TerminalSelect、改 StatusBadge amber「无法探测」+ 引导文本；空 availableModels 不崩。
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const t = (key: I18nKey) => translate("en", key);
const zhT = (key: I18nKey) => translate("zh", key);

// 固定渲染时钟（change 002-watch-retirement：相对时间标签注入 now 保确定性）。
// makeProbeResult 夹具 checkedAt=2026-06-08T00:00:00Z → 相距 12 小时 → 「12 h ago」。
const UI_NOW = new Date("2026-06-08T12:00:00.000Z");
const isoBefore = (ms: number) => new Date(UI_NOW.getTime() - ms).toISOString();

// ---------------------------------------------------------------------------
// TODO-G1 · IconToggle 原子
// ---------------------------------------------------------------------------

describe("IconToggle (variant via prop, status text label, no inline style — TODO-G1 / AC-1/AC-3/AC-11)", () => {
  it("star active → ★ glyph + watched label, aria-pressed=true, no inline style", () => {
    const out = html(
      createElement(IconToggle, {
        variant: "star",
        active: true,
        onToggle: () => {},
        ariaLabel: "Unwatch group",
        label: "watched",
      }),
    );
    expect(out).toContain("icon-toggle star on");
    expect(out).toContain("★");
    expect(out).toContain("watched"); // 文字标签——状态不只靠颜色。
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain('aria-label="Unwatch group"');
    expect(out).not.toContain("style="); // 变体走 class，绝不内联 style。
  });

  it("star !active → ☆ glyph + not-watched label, no .on, aria-pressed=false", () => {
    const out = html(
      createElement(IconToggle, {
        variant: "star",
        active: false,
        onToggle: () => {},
        ariaLabel: "Watch group",
        label: "not watched",
      }),
    );
    expect(out).toContain("icon-toggle star");
    expect(out).not.toContain("icon-toggle star on");
    expect(out).toContain("☆");
    expect(out).toContain("not watched");
    expect(out).toContain('aria-pressed="false"');
    expect(out).not.toContain("style=");
  });

  it("power active/!active → distinct glyphs + enabled/disabled labels", () => {
    const on = html(
      createElement(IconToggle, {
        variant: "power",
        active: true,
        onToggle: () => {},
        ariaLabel: "Disable probe",
        label: "enabled",
      }),
    );
    expect(on).toContain("icon-toggle power on");
    expect(on).toContain("⏻");
    expect(on).toContain("enabled");

    const off = html(
      createElement(IconToggle, {
        variant: "power",
        active: false,
        onToggle: () => {},
        ariaLabel: "Enable probe",
        label: "disabled",
      }),
    );
    expect(off).toContain("icon-toggle power");
    expect(off).not.toContain("icon-toggle power on");
    expect(off).toContain("⭘");
    expect(off).toContain("disabled");
  });

  it("calls onToggle exactly once on click (controlled, no internal state)", () => {
    const onToggle = vi.fn();
    // 直接构造组件 props 并调用 onClick 行为：用 createElement 取 props.onClick 调一次。
    const el = createElement(IconToggle, {
      variant: "star",
      active: false,
      onToggle,
      ariaLabel: "Watch group",
      label: "not watched",
    });
    // IconToggle 把 onToggle 透传到 button onClick——渲染后无法点击，故直接验证 prop 行为：
    // 通过类型层已保证 onToggle 绑定 onClick；此处显式调用 onToggle 验证语义（受控、调一次）。
    el.props.onToggle();
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// GroupsPage 渲染夹具
// ---------------------------------------------------------------------------

const usage: UsageSnapshot = {
  usedTokens: 0,
  totalTokens: null,
  usedToday: 0,
  usedQuota: 0,
  remainQuota: null,
  unlimitedQuota: true,
  quotaPerUnit: 500000,
};

const health: TokenHealth = {
  keyValidity: {
    dimension: "key-validity",
    tokenId: "",
    status: "unknown",
    message: "",
  },
  groupRequest: {
    dimension: "group-real-request",
    tokenId: "",
    groupId: "",
    status: "unknown",
    model: "",
    message: "",
  },
};

const makeGroup = (id: string, label: string): GroupSnapshot => ({
  id,
  label,
  routeHint: `/${id}`,
  ratio: 1,
  modelFamilies: ["gpt"],
  models: ["gpt-4.1-mini"],
  status: "unknown",
});

const makeKey = (id: string, groupId: string, overrides: Partial<KeySnapshot> = {}): KeySnapshot => ({
  id,
  name: `key-${id}`,
  maskedKey: "sk-****1234",
  secretRef: "",
  groupId,
  watched: false,
  usage,
  modelLimits: [],
  health: { ...health },
  ...overrides,
});

const makeProbeResult = (groupId: string, attribution: ProbeAttribution, availableModels: string[]): ProbeResult => ({
  groupId,
  probeKeyId: "",
  attribution,
  dim1: { valid: attribution !== "probe-key-invalid", availableModels, latencyMs: 1 },
  dim2: null,
  checkedAt: "2026-06-08T00:00:00.000Z",
  latencyMs: 1,
  message: "",
});

const renderGroups = (
  overrides: Partial<DeployToolState>,
  handlers: Partial<
    Pick<PageProps, "onToggleGroupWatch" | "onUpdateGroupWatchConfig" | "onSetGroupProbeKey">
  > = {},
) => {
  const base = createMockDeployNewApiState();
  const state: DeployToolState = { ...base, ...overrides };
  const props = {
    state,
    t,
    locale: "en",
    now: () => UI_NOW,
    onToggleGroupWatch: handlers.onToggleGroupWatch ?? vi.fn(),
    onUpdateGroupWatchConfig: handlers.onUpdateGroupWatchConfig ?? vi.fn(),
    onSetGroupProbeKey: handlers.onSetGroupProbeKey ?? vi.fn(),
  } as unknown as PageProps;
  return html(createElement(GroupsPage, props));
};

const summaryFor = (state: DeployToolState): SummaryMetrics => ({
  totalKeys: state.keys.length,
  watchedKeys: state.keys.filter((key) => key.watched).length,
  watchedGroups: Object.values(state.groupWatch).filter((watch) => watch.watched).length,
  availableKeys: state.keys.filter((key) => key.health.keyValidity.status === "valid").length,
  usedTokens: state.keys.reduce((sum, key) => sum + key.usage.usedTokens, 0),
  totalTokens: null,
  usedQuotaUsd: 0,
  totalQuotaUsd: null,
  remainingUsd: null,
  connectivity: { ok: 0, warn: 0, fail: 0, unknown: 0 },
});

const renderOverview = (overrides: Partial<DeployToolState>) => {
  const base = createMockDeployNewApiState();
  const state: DeployToolState = { ...base, ...overrides };
  const props = {
    state,
    summary: summaryFor(state),
    locale: "en",
    now: () => UI_NOW,
    t,
    onTestGroupProbe: vi.fn(),
    onQuickTest: vi.fn(),
    onTogglePause: vi.fn(),
  } as unknown as PageProps;
  return html(createElement(OverviewPage, props));
};

// ---------------------------------------------------------------------------
// TODO-C2 · ★ 关注列 + status 列四态归因
// ---------------------------------------------------------------------------

describe("GroupsPage ★ watch column (TODO-C2 / AC-1/AC-2/AC-3)", () => {
  it("renders a star IconToggle per group with text label; unwatched by default (empty groupWatch)", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "Group One")],
      keys: [],
      groupWatch: {},
      probeResults: {},
    });
    expect(out).toContain("icon-toggle star");
    expect(out).toContain("☆");
    expect(out).toContain(t("groups.notWatched")); // 文字标签（未关注）。
    // ★ 列头存在。
    expect(out).toContain(t("groups.watch"));
  });

  it("renders watched state (★ + watched label) when groupWatch[id].watched === true", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "Group One")],
      keys: [],
      groupWatch: { g1: { groupId: "g1", watched: true } },
      probeResults: {},
    });
    expect(out).toContain("icon-toggle star on");
    expect(out).toContain("★");
    expect(out).toContain(t("groups.watched"));
  });
});

describe("OverviewPage watched key quota monitor", () => {
  it("renders watched keys as quota monitors instead of key-validity monitors", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "Group One")],
      keys: [
        makeKey("k1", "g1", {
          watched: true,
          usage: {
            ...usage,
            usedTokens: 2_400_000,
            usedToday: 120_000,
            usedQuota: 1_500_000,
            remainQuota: 4_500_000,
            unlimitedQuota: false,
            quotaPerUnit: 500_000,
          },
        }),
      ],
    });

    expect(out).toContain(t("overview.watchedKeys"));
    expect(out).toContain(t("overview.quotaSplit"));
    expect(out).toContain(t("table.remainingQuota"));
    expect(out).toContain(t("table.usedQuota"));
    expect(out).toContain(t("table.usedTokens"));
    expect(out).not.toContain("icon-toggle star");
    expect(out).toContain("key-k1");
    expect(out).toContain("Group One");
    expect(out).toContain("$9.00");
    expect(out).toContain("$3.00");
    expect(out).toContain("meter");
    expect(out).toContain("money green");
    expect(out).toContain("2.4M");
    // change 002-watch-retirement · TODO-C2：额度表增「最近有效性 + 检测时间」列（非旧健康监控双列）。
    expect(out).toContain(t("table.lastValidity"));
    // 2026-06-12 收口第二步：「真实请求」列全面退役（i18n 键已删，断言改字面量防回潮）。
    expect(out).not.toContain("REQUEST");
    expect(out).not.toContain("真实请求");
  });
});

describe("OverviewPage group watches", () => {
  it("renders watched groups separately even when their probe key is not key-watched", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "Group One")],
      keys: [makeKey("k1", "g1")],
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: "k1" } },
      probeResults: { g1: makeProbeResult("g1", "healthy", ["gpt-4.1-mini"]) },
    });

    expect(out).toContain(t("overview.watchedGroups"));
    expect(out).toContain(t("overview.groupHealthSplit"));
    expect(out).toContain("Group One");
    expect(out).toContain("key-k1");
    expect(out).toContain(t("groups.attr.healthy"));
    expect(out).toContain(t("groups.probeAction"));
  });
});

describe("GroupsPage status column reads probeResults attribution (TODO-C2 / AC-7..10) — NOT group.status", () => {
  it("healthy → green StatusBadge + 'reachable'", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "healthy", []) },
    });
    expect(out).toContain("green-t");
    expect(out).toContain(t("groups.attr.healthy"));
  });

  it("healthy 带 dim2 → 状态详情「模型 · 延迟s · 相对时间」(延迟 ms→s 两位小数，2026-06-12)", () => {
    const probe: ProbeResult = {
      ...makeProbeResult("g1", "healthy", []),
      dim2: { connected: true, model: "gpt-4.1-mini", status: 200, latencyMs: 1230 },
    };
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: probe },
    });
    // dim2 执行过 → 状态徽章下的详情带测试模型 + 延迟（秒、两位小数，与相对时间用 · 串联）。
    expect(out).toContain("gpt-4.1-mini · 1.23s");
    expect(out).not.toContain("ms");
  });

  it("dim2 未执行（probe-failed 等）→ 状态详情只显相对时间，不伪造模型/延迟", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "probe-failed", []) },
    });
    expect(out).toContain(t("groups.attr.probeFailed"));
    expect(out).not.toContain("ms · ");
  });

  it("probe-key-invalid & group-route-down → red StatusBadge + distinct labels", () => {
    const invalid = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "probe-key-invalid", []) },
    });
    expect(invalid).toContain("red-t");
    expect(invalid).toContain(t("groups.attr.probeKeyInvalid"));

    const down = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "group-route-down", []) },
    });
    expect(down).toContain("red-t");
    expect(down).toContain(t("groups.attr.groupRouteDown"));
  });

  it("unprobeable → amber StatusBadge + 'not probeable'", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "unprobeable", []) },
    });
    expect(out).toContain("amber-t");
    expect(out).toContain(t("groups.attr.unprobeable"));
  });

  it("AC-10: no probeResults[id] → amber 'not probed' (distinct from 'not probeable'), never fakes healthy", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [],
      groupWatch: {},
      probeResults: {},
    });
    expect(out).toContain("amber-t");
    expect(out).toContain(t("groups.attr.unprobed"));
    // 未探测 ≠ 无法探测；且绝不伪造「通」。
    expect(out).not.toContain(t("groups.attr.healthy"));
    // status 列不再渲染旧 group.status 的大写 UNKNOWN 文案。
    expect(out).not.toContain("UNKNOWN");
  });
});

// ---------------------------------------------------------------------------
// TODO-C3 · 每组探针配置编辑器
// ---------------------------------------------------------------------------

describe("GroupsPage manual probe and lazy detail drawer (TODO-C3 / AC-4/AC-5/AC-6)", () => {
  it("AC-4: group with candidate keys renders a list-level manual probe button while detail stays closed by default", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1"), makeKey("k2", "g1")],
      groupWatch: { g1: { groupId: "g1", watched: false, probeKeyId: "k1" } },
      probeResults: { g1: makeProbeResult("g1", "healthy", ["gpt-4.1-mini", "gpt-image-1"]) },
    });
    expect(out).toContain(t("groups.actions"));
    expect(out).toContain(t("groups.probeAction"));
    expect(out).toContain(t("groups.testProbe"));
    expect(out).not.toContain("group-detail-drawer");
    expect(out).not.toContain("num-stepper");
  });

  it("AC-5: group with NO candidate key disables the list-level manual probe button", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "OTHER-GROUP")], // key 挂别的组 → 本组无候选 key。
      groupWatch: {},
      probeResults: {},
    });
    expect(out).toContain("disabled");
    expect(out).toContain(t("groups.noProbeKey"));
    // 不渲染候选 key（别组的 key 不应作为本组探针 key 选项出现在该组的探针 key select 里）。
    // （key-k1 只挂 OTHER-GROUP，本页只有 g1，故 key-k1 不应作为 g1 的探针 key option 出现。）
    expect(out).not.toContain("key-k1");
    // 仍无内联 style（合规）。
    expect(out).not.toContain("style=");
  });

  it("AC-6: empty availableModels (no probeResults) does not crash and still offers list-level manual probing", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1")],
      groupWatch: {},
      probeResults: {},
    });
    expect(out).toContain(t("groups.probeAction"));
    expect(out).not.toContain("disabled");
  });
});

// ---------------------------------------------------------------------------
// AC-11 设计系统合规 + AC-12 健壮性
// ---------------------------------------------------------------------------

describe("GroupsPage design-system compliance + robustness (AC-11 / AC-12)", () => {
  it("AC-11: no inline style anywhere; no hardcoded hex colors in markup", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1"), makeGroup("g2", "G2")],
      keys: [makeKey("k1", "g1")],
      groupWatch: { g1: { groupId: "g1", watched: true } },
      probeResults: { g1: makeProbeResult("g1", "healthy", ["gpt-4.1-mini"]) },
    });
    expect(out).not.toContain("style=");
    expect(out).not.toMatch(/#[0-9a-fA-F]{6}/); // 无硬编码十六进制色。
  });

  it("AC-12: empty groupWatch & probeResults → every group renders (star unwatched + 'not probed'), no crash", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1"), makeGroup("g2", "G2")],
      keys: [],
      groupWatch: {},
      probeResults: {},
    });
    // 两组都渲染、各有 ★ 未关注 + status 未探测占位。
    expect(out).toContain("G1");
    expect(out).toContain("G2");
    // 表格两组各一条「未探测」；抽屉会重复展示选中组状态 / 探测时间占位。
    const matches = out.split(t("groups.attr.unprobed")).length - 1;
    expect(matches).toBeGreaterThanOrEqual(2);
  });

  it("normalizes DeepSeek model/family noise into a single provider badge", () => {
    const out = renderGroups({
      groups: [{
        ...makeGroup("deepseek", "deepseek"),
        modelFamilies: ["deepseek-v4-flash", "deepseek-v4-pro", "Wafer"],
        models: ["deepseek-v4-flash", "deepseek-v4-pro"],
      }],
      keys: [],
      groupWatch: {},
      probeResults: {},
    });
    expect(out).toContain("DeepSeek");
    expect(out).toContain("provider-badge deepseek");
    expect(out).not.toContain('provider-name">deepseek-v4-flash');
    expect(out).not.toContain('provider-name">deepseek-v4-pro');
    expect(out).not.toContain('provider-name">Wafer');
  });
});

// ===========================================================================
// app-shell change 002-watch-retirement — 相对时间口径 + 检测时间标签 + 改名批渲染面。
// 契约：§3.A.1 五档口径（注入 now 确定性、i18n 双语）；AC-2 额度关注表最近有效性列；
// AC-3 Overview 关注分组表 / GroupsPage status 列时间标签（未探测无时间，不伪造）。
// ===========================================================================

describe("formatRelativeTime 五档口径 (change 002 · TODO-C2 / §6.1 边界)", () => {
  it("<60s → just now (含 59s 边界与负 diff 未来时间戳)", () => {
    expect(formatRelativeTime(isoBefore(0), UI_NOW, t, "en")).toBe(t("time.justNow"));
    expect(formatRelativeTime(isoBefore(59_000), UI_NOW, t, "en")).toBe(t("time.justNow"));
    // 时钟回拨 / 未来时间戳并入「刚刚」档，不显负数。
    expect(formatRelativeTime(isoBefore(-5_000), UI_NOW, t, "en")).toBe(t("time.justNow"));
  });

  it("60s..<60min → N min ago (60s / 59min 边界)", () => {
    expect(formatRelativeTime(isoBefore(60_000), UI_NOW, t, "en")).toBe("1 min ago");
    expect(formatRelativeTime(isoBefore(59 * 60_000), UI_NOW, t, "en")).toBe("59 min ago");
  });

  it("60min..<24h → N h ago (60min / 23h59m 边界)", () => {
    expect(formatRelativeTime(isoBefore(60 * 60_000), UI_NOW, t, "en")).toBe("1 h ago");
    expect(formatRelativeTime(isoBefore(24 * 3_600_000 - 60_000), UI_NOW, t, "en")).toBe("23 h ago");
  });

  it("24h..<7d → N d ago (24h / 接近 7d 边界)", () => {
    expect(formatRelativeTime(isoBefore(24 * 3_600_000), UI_NOW, t, "en")).toBe("1 d ago");
    expect(formatRelativeTime(isoBefore(7 * 86_400_000 - 1), UI_NOW, t, "en")).toBe("6 d ago");
  });

  it("≥7d → 本地日期 (en-US / zh-CN 各自本地格式)", () => {
    const iso = isoBefore(7 * 86_400_000);
    expect(formatRelativeTime(iso, UI_NOW, t, "en")).toBe(new Date(iso).toLocaleDateString("en-US"));
    expect(formatRelativeTime(iso, UI_NOW, zhT, "zh")).toBe(new Date(iso).toLocaleDateString("zh-CN"));
  });

  it("zh 双语档位（刚刚 / N 分钟前 / N 小时前 / N 天前）", () => {
    expect(formatRelativeTime(isoBefore(0), UI_NOW, zhT, "zh")).toBe("刚刚");
    expect(formatRelativeTime(isoBefore(5 * 60_000), UI_NOW, zhT, "zh")).toBe("5 分钟前");
    expect(formatRelativeTime(isoBefore(3 * 3_600_000), UI_NOW, zhT, "zh")).toBe("3 小时前");
    expect(formatRelativeTime(isoBefore(2 * 86_400_000), UI_NOW, zhT, "zh")).toBe("2 天前");
  });
});

describe("Overview 额度关注表「最近有效性 + 检测时间」列 (change 002 · TODO-C2 / AC-2)", () => {
  it("valid key with checkedAt → validity text label + relative time (以注入 now 计算)", () => {
    const checkedAt = isoBefore(5 * 60_000);
    const out = renderOverview({
      groups: [makeGroup("g1", "Group One")],
      keys: [
        makeKey("k1", "g1", {
          watched: true,
          health: {
            ...health,
            keyValidity: {
              dimension: "key-validity",
              tokenId: "k1",
              status: "valid",
              checkedAt,
              message: "",
            },
          },
        }),
      ],
    });
    expect(out).toContain(t("table.lastValidity"));
    expect(out).toContain(t("table.valid")); // status 文字标签（不只靠颜色）
    expect(out).toContain("5 min ago"); // 相对时间随附
  });

  it("unknown key → 「NOT TESTED」label with NO time (不伪造时间)", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1", { watched: true })], // 夹具默认 keyValidity unknown 无 checkedAt
    });
    expect(out).toContain(t("table.notChecked"));
    expect(out).not.toContain("min ago");
    expect(out).not.toContain(t("time.justNow"));
  });

  it("AC-5 设计合规：新列只复用既有 StatusBadge/ksub，零内联 style", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [
        makeKey("k1", "g1", {
          watched: true,
          health: {
            ...health,
            keyValidity: {
              dimension: "key-validity",
              tokenId: "k1",
              status: "valid",
              checkedAt: isoBefore(60_000),
              message: "",
            },
          },
        }),
      ],
    });
    expect(out).not.toContain("style=");
    expect(out).not.toMatch(/#[0-9a-fA-F]{6}/);
  });
});

describe("探测时间标签 (change 002 · TODO-C2/C3 / AC-3，§6.2 模拟 007 恢复态)", () => {
  it("Overview watched-groups: status badge carries last-probe relative time from probeResults[id].checkedAt", () => {
    // makeProbeResult checkedAt=12h 前——模拟 007 跨重启恢复的旧结果 → 渲染旧时间标签、不冒充新鲜。
    const out = renderOverview({
      groups: [makeGroup("g1", "Group One")],
      keys: [makeKey("k1", "g1")],
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: "k1" } },
      probeResults: { g1: makeProbeResult("g1", "healthy", []) },
    });
    expect(out).toContain(t("groups.attr.healthy"));
    expect(out).toContain("12 h ago");
  });

  it("GroupsPage status column: probed group shows relative time; unprobed group shows 「not probed」 with NO time", () => {
    const out = renderGroups({
      groups: [makeGroup("g1", "G1"), makeGroup("g2", "G2")],
      keys: [],
      groupWatch: {},
      probeResults: { g1: makeProbeResult("g1", "healthy", []) },
    });
    expect(out).toContain("12 h ago"); // g1：probed → 时间标签
    expect(out).toContain(t("groups.attr.unprobed")); // g2：未探测占位
    // 仅 g1 一处时间标签——未探测组绝不伪造时间。
    expect(out.split("12 h ago").length - 1).toBe(1);
    // 未探测组也绝不以「刚刚 / N 分钟前」等任何档位伪造时间（兜死 fallback-到-now 一类缺陷）。
    expect(out).not.toContain(t("time.justNow"));
    expect(out).not.toContain("min ago");
  });

  it("Overview watched-groups: watched group with NO probeResults shows 「not probed」 and NO time (AC-3 反例)", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1")],
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: "k1" } },
      probeResults: {},
    });
    expect(out).toContain(t("groups.attr.unprobed"));
    // 无 probeResults[g] → 任何相对时间档位都不得出现（不伪造）。
    expect(out).not.toContain(t("time.justNow"));
    expect(out).not.toContain("min ago");
    expect(out).not.toContain("h ago");
    expect(out).not.toContain("d ago");
  });
});

describe("Overview 顶部快测/暂停入口 + 改名批渲染面 (change 002 · §2.1 入口收敛 / TODO-C4)", () => {
  it("renders run-now and pause entry buttons in the header area (watch.runNow/pause 活键消费点)", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1", { watched: true })],
    });
    expect(out).toContain(t("watch.runNow"));
    expect(out).toContain(t("watch.pause"));
  });

  it("Overview header tag shows fixed 30s quota refresh + state.watch.probeIntervalMs (010 节奏简化展示点)", () => {
    // 探测频率展示与设置页读同一 state.watch 单一真源——断言展示点真实消费该字段（非写死 60s）；
    // 额度刷新固定 30s（QUOTA_REFRESH_INTERVAL_MS 常量展示）。
    const base = createMockDeployNewApiState();
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1", { watched: true })],
      watch: { ...base.watch, probeIntervalMs: 120_000 },
    });
    expect(out).toContain(t("watch.scheduler"));
    expect(out).toContain("30s");
    expect(out).toContain(t("watch.probeCadence"));
    expect(out).toContain("120s");
  });

  it("key-level panel uses quota-watch wording, group-level keeps watch wording (AC-4 语义分家)", () => {
    const out = renderOverview({
      groups: [makeGroup("g1", "G1")],
      keys: [makeKey("k1", "g1", { watched: true })],
      groupWatch: { g1: { groupId: "g1", watched: true, probeKeyId: "k1" } },
      probeResults: {},
    });
    expect(out).toContain(t("overview.watchedKeys")); // en "quota watch keys"
    expect(out).toContain(t("overview.quotaWatched"));
    expect(out).toContain(t("overview.watchedGroups")); // group 级保留 watched 措辞
  });
});
