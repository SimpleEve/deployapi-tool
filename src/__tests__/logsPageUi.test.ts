import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventLog, LogsPage, OverviewPage, SettingsPage, type PageProps } from "../components/Pages";
import { KeyTable } from "../components/KeyTable";
import { NumberStepper } from "../components/ui";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import { formatEventMessage, translate, type I18nKey } from "../lib/i18n";
import type { DeployToolState, EventLogEntry, SpendReadout, SummaryMetrics } from "../lib/models";
import { DEFAULT_QUOTA_PER_UNIT } from "../lib/quota";

// 防御性：组件 SSR 绝不触真实 Tauri invoke / OS keychain（与既有 UI 测试同约定）。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

/**
 * app-shell change 004-log-page-dashboard-slim · UI 契约测试（TODO-T2）。
 *
 * 复用 node-only `renderToStaticMarkup` 约定（断言走类名 / 文本 / 属性，零新增第三方依赖）。
 * 编码契约：
 *  - TODO-C2 Overview 瘦身：SSR 不含 ClientCards 痕迹（.cli / clientsDesc 文案）与事件日志区；
 *  - TODO-C3 LogsPage：清空按钮（danger sm）+ 条数 + 保留策略 tag + EventLog；零内联 style / 零硬编码色；
 *  - TODO-C4 EventLog：结构化键经 formatEventMessage 按当前语言渲染（中英切换整体跟随）、
 *    缺失键回显键名防崩、空态 logs.empty 占位；
 *  - TODO-C5 Settings：日志区两个 NumberStepper（100–10000 step100 / 1–90 step1）天/条原值写回（无秒换算）。
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const t = (key: I18nKey) => translate("en", key);
const zhT = (key: I18nKey) => translate("zh", key);
const UI_NOW = new Date("2026-06-08T12:00:00.000Z");

const summaryFor = (state: DeployToolState): SummaryMetrics => ({
  totalKeys: state.keys.length,
  watchedKeys: state.keys.filter((key) => key.watched).length,
  watchedGroups: Object.values(state.groupWatch).filter((watch) => watch.watched).length,
  availableKeys: state.keys.filter((key) => key.health.keyValidity.status === "valid").length,
  usedTokens: 0,
  totalTokens: null,
  usedQuotaUsd: 0,
  totalQuotaUsd: null,
  remainingUsd: null,
  connectivity: { ok: 0, warn: 0, fail: 0, unknown: 0 },
});

const spendReadout = (quotaUsd: number, tokenUsed: number): SpendReadout => {
  const quota = quotaUsd * DEFAULT_QUOTA_PER_UNIT;
  return {
    buckets: [{ timestamp: 1_717_545_600, quota, quotaUsd, tokenUsed, count: 1 }],
    money: { availability: "available", windowQuota: quota, windowQuotaUsd: quotaUsd, source: "buckets" },
    token: { availability: "available" },
    quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  };
};

const structuredEvents: EventLogEntry[] = [
  {
    id: "evt-0-a",
    at: "2026-06-08T11:59:00.000Z",
    level: "ok",
    messageKey: "events.groupRequestResult",
    params: { name: "claude-prod-main", status: "ok" },
    tokenId: "key_claude_prod_main",
  },
  {
    id: "evt-1-b",
    at: "2026-06-08T11:58:00.000Z",
    level: "warn",
    messageKey: "events.ratioUp",
    params: { group: "vip", old: 1, new: 2, pct: "100%" },
  },
];

const renderOverview = (overrides: Partial<DeployToolState> = {}) => {
  const state: DeployToolState = { ...createMockDeployNewApiState(), ...overrides };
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

const logsProps = (overrides: Partial<DeployToolState> = {}, locale: "en" | "zh" = "en") => {
  const state: DeployToolState = {
    ...createMockDeployNewApiState(),
    events: structuredEvents,
    ...overrides,
  };
  return {
    state,
    summary: summaryFor(state),
    locale,
    t: locale === "zh" ? zhT : t,
    now: () => UI_NOW,
    onClearEventLog: vi.fn(),
  } as unknown as PageProps;
};

const renderLogs = (overrides: Partial<DeployToolState> = {}, locale: "en" | "zh" = "en") =>
  html(createElement(LogsPage, logsProps(overrides, locale)));

// ---------------------------------------------------------------------------
// TODO-C2 · Overview 瘦身（dashboard 只剩 tiles + 额度关注表 + 关注分组表）
// ---------------------------------------------------------------------------

describe("OverviewPage slim (change 004 · TODO-C2 / AC-2)", () => {
  it("renders NO client cards section and NO event log section anymore", () => {
    const out = renderOverview();
    // ClientCards 痕迹：根类 .clients/.cli 与旧 clientsDesc 文案全部不在（键已随段落删除，断言改字面量防回潮）。
    expect(out).not.toContain('class="cli"');
    expect(out).not.toContain('class="clients compact"');
    expect(out).not.toContain("local apply | distinct from group switch");
    // 事件日志区不在（面板标题 + 日志行类名）。
    expect(out).not.toContain(t("eventLog.title"));
    expect(out).not.toContain("logrow");
  });

  it("still renders the surviving dashboard blocks (tiles + quota watch table)", () => {
    const out = renderOverview();
    expect(out.match(/class="tile"/g)).toHaveLength(5);
    expect(out).not.toContain(`<div class="k">${t("common.keys")}</div>`);
    expect(out).toContain(t("overview.watchedKeys"));
    expect(out).toContain(t("overview.connectivity"));
    expect(out).toContain(t("overview.usedQuota"));
  });

  it("renders today's and this week's spend tiles with quota and M-token totals", () => {
    const out = renderOverview({
      spend: spendReadout(1.25, 123_456),
      weekSpend: spendReadout(4.5, 2_500_000),
    });

    expect(out).toContain(t("overview.todaySpend"));
    expect(out).toContain("$1.25");
    expect(out).toContain("0.12M tokens");
    expect(out).toContain(t("overview.weekSpend"));
    expect(out).toContain("$4.50");
    expect(out).toContain("2.5M tokens");
  });

  it("keeps the deploy-api link separate from the client API base URL", () => {
    const out = renderOverview();
    expect(out).toContain("https://deploy-api.com");
    expect(out).not.toContain("https://direct.deploy-api.com/");
  });
});

// ---------------------------------------------------------------------------
// 客户端注入入口隐藏 — 密钥表不再暴露 Claude / Codex 写入按钮
// ---------------------------------------------------------------------------

describe("KeyTable view-only client action surface", () => {
  it("keeps key validity testing but removes Claude/Codex apply buttons", () => {
    const state = createMockDeployNewApiState();
    const out = html(
      createElement(KeyTable, {
        keys: state.keys,
        groups: state.groups,
        state,
        locale: "en",
        t,
        onToggleWatch: vi.fn(),
        onTestKey: vi.fn(),
      }),
    );

    expect(out).toContain(t("table.keyAction"));
    expect(out).not.toMatch(/<button[^>]*>Claude<\/button>/);
    expect(out).not.toMatch(/<button[^>]*>Codex<\/button>/);
  });
});

// ---------------------------------------------------------------------------
// TODO-C3 · LogsPage（清空 + 条数 + 保留策略提示 + EventLog；design-handbook 红线）
// ---------------------------------------------------------------------------

describe("LogsPage (change 004 · TODO-C3 / AC-3/AC-5)", () => {
  it("renders structured entries through formatEventMessage in the CURRENT locale (en)", () => {
    const out = renderLogs();
    expect(out).toContain(
      formatEventMessage("en", "events.groupRequestResult", { name: "claude-prod-main", status: "ok" }),
    );
    expect(out).toContain("Group vip ratio ↑ 1 → 2 (100%).");
  });

  it("re-renders the SAME history in zh when the locale switches (历史整体跟随语言)", () => {
    const out = renderLogs({}, "zh");
    expect(out).toContain("claude-prod-main 分组真实请求：ok。");
    expect(out).toContain("分组 vip 倍率 ↑ 1 → 2（100%）。");
    expect(out).toContain(zhT("logs.clear")); // 清空日志
  });

  it("renders the clear button as the shared danger sm Button atom wired to onClearEventLog", () => {
    const out = renderLogs();
    expect(out).toContain("cbtn danger sm");
    expect(out).toContain(t("logs.clear"));

    // prop 级行为断言（SSR 无法点击）：取元素树中清空按钮的 onClick 调一次。
    const props = logsProps();
    const tree = LogsPage(props) as unknown as { props: Record<string, unknown> };
    const collect = (node: unknown, acc: Array<{ type: unknown; props: Record<string, never> }> = []) => {
      if (Array.isArray(node)) {
        for (const child of node) collect(child, acc);
        return acc;
      }
      if (!node || typeof node !== "object") return acc;
      const el = node as { type: unknown; props: Record<string, never> };
      if (el.props !== undefined) {
        acc.push(el);
        collect((el.props as Record<string, unknown>).children, acc);
      }
      return acc;
    };
    const clearButton = collect(tree).find(
      (el) => (el.props as Record<string, unknown>).variant === "danger",
    );
    expect(clearButton).toBeDefined();
    (clearButton?.props as unknown as { onClick: () => void }).onClick();
    expect(props.onClearEventLog).toHaveBeenCalledTimes(1);
  });

  it("shows the entry count and the retention-policy tag from the live watch config", () => {
    const out = renderLogs();
    expect(out).toContain(`2 ${t("logs.count")}`);
    // 保留策略提示插值自 watch 配置（mock 默认 1000/7）。
    expect(out).toContain("keep 1000 entries / 7 days");
  });

  it("renders the logs.empty placeholder instead of a blank panel when there are no entries", () => {
    const out = renderLogs({ events: [] });
    expect(out).toContain(t("logs.empty"));
    expect(out).not.toContain("logrow");
  });

  it("design red lines: no inline style, no hardcoded hex colors", () => {
    const out = renderLogs();
    expect(out).not.toContain("style=");
    expect(out).not.toMatch(/#[0-9a-fA-F]{6}/);
  });
});

// ---------------------------------------------------------------------------
// TODO-C4 · EventLog 组件（缺失键回显键名防崩）
// ---------------------------------------------------------------------------

describe("EventLog renders messageKey verbatim when the key is missing (change 004 · TODO-C4 防崩)", () => {
  it("falls back to the raw key for entries persisted by an older/renamed catalog", () => {
    const out = html(
      createElement(EventLog, {
        events: [
          {
            id: "evt-legacy",
            at: "2026-06-08T11:00:00.000Z",
            level: "info",
            messageKey: "events.renamedAwayKey",
          },
        ],
        locale: "en",
        t,
      }),
    );
    expect(out).toContain("events.renamedAwayKey");
  });
});

// ---------------------------------------------------------------------------
// TODO-C5 · Settings 日志保留区（两个 NumberStepper，天/条原值写回）
// ---------------------------------------------------------------------------

describe("SettingsPage log retention section (change 004 · TODO-C5 / AC-4)", () => {
  const buildTree = (onUpdateWatch: ReturnType<typeof vi.fn>) =>
    SettingsPage({
      state: createMockDeployNewApiState(),
      t,
      theme: "dark",
      locale: "en",
      service: { updateServerProfile: vi.fn(), loadFromServer: vi.fn() },
      credential: { store: vi.fn(), probe: vi.fn(), exists: vi.fn() },
      onUpdateWatch,
      onThemeChange: vi.fn(),
      onLocaleChange: vi.fn(),
    } as unknown as PageProps);

  type AnyElement = { type: unknown; props: Record<string, any> };
  const collectElements = (node: unknown, acc: AnyElement[] = []): AnyElement[] => {
    if (Array.isArray(node)) {
      for (const child of node) collectElements(child, acc);
      return acc;
    }
    if (!node || typeof node !== "object") return acc;
    const el = node as AnyElement;
    if (el.props !== undefined) {
      acc.push(el);
      collectElements(el.props.children, acc);
    }
    return acc;
  };

  const renderSettings = () => html(createElement(SettingsPage, {
    state: createMockDeployNewApiState(),
    t,
    theme: "dark",
    locale: "en",
    service: { updateServerProfile: vi.fn(), loadFromServer: vi.fn() },
    credential: { store: vi.fn(), probe: vi.fn(), exists: vi.fn() },
    onUpdateWatch: vi.fn(),
    onThemeChange: vi.fn(),
    onLocaleChange: vi.fn(),
  } as unknown as PageProps));

  it("renders the log section with both retention controls bound to current values + the note", () => {
    const out = renderSettings();
    expect(out).toContain(t("settings.logSection"));
    expect(out).toContain(t("settings.logMaxEntries"));
    expect(out).toContain(t("settings.logMaxAgeDays"));
    expect(out).toContain(t("settings.logRetentionNote"));
    expect(out).toContain('value="1000"');
    expect(out).toContain('value="7"');
  });

  it("steppers carry the pinned bounds (100–10000 step100 / 1–90 step1) and commit RAW values (no unit conversion)", () => {
    const onUpdateWatch = vi.fn();
    const steppers = collectElements(buildTree(onUpdateWatch)).filter((el) => el.type === NumberStepper);
    const maxEntries = steppers.find((el) => el.props.ariaLabel === t("settings.logMaxEntries"));
    const maxAgeDays = steppers.find((el) => el.props.ariaLabel === t("settings.logMaxAgeDays"));

    expect(maxEntries?.props).toMatchObject({ min: 100, max: 10_000, step: 100, value: 1000 });
    expect(maxAgeDays?.props).toMatchObject({ min: 1, max: 90, step: 1, value: 7 });

    // 天/条原值写回（秒口径不适用——无 ×1000 换算）。
    maxEntries?.props.onChange(500);
    expect(onUpdateWatch).toHaveBeenCalledWith({ logMaxEntries: 500 });
    maxAgeDays?.props.onChange(14);
    expect(onUpdateWatch).toHaveBeenCalledWith({ logMaxAgeDays: 14 });
  });
});
