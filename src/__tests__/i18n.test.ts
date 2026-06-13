import { describe, expect, it } from "vitest";
import { formatEventMessage, messages, translate, type I18nKey, type Locale } from "../lib/i18n";

const requiredKeys: I18nKey[] = [
  "nav.overview",
  "nav.keys",
  "nav.groups",
  "nav.settings",
  "status.reqOk",
  "status.live",
  "tray.exitApp",
  "hints.refresh",
  "overview.host",
  "overview.todaySpend",
  "overview.weekSpend",
  "keys.explain",
  "groups.title",
  "watch.scheduler",
  "settings.uiPreferences",
  "settings.theme",
  "settings.language",
  "table.key",
  // 9 项修正新增的对外可见键（项5/6/8/9 · 托盘+品牌+窗口控件 i18n）。
  "brand.name",
  "brand.builtWith",
  "window.minimize",
  "window.close",
  "table.atTime",
  "client.selectKeyPlaceholder",
];

describe("i18n messages", () => {
  it("defines required app surface keys for every locale", () => {
    const locales = Object.keys(messages) as Locale[];

    for (const locale of locales) {
      for (const key of requiredKeys) {
        expect(messages[locale][key], `${locale}.${key}`).toBeTruthy();
      }
    }
  });

  it("maps visible navigation labels by locale", () => {
    expect(translate("en", "nav.settings")).toBe("SETTINGS");
    expect(translate("zh", "nav.settings")).toBe("设置");
  });

  it("zh has a real translation for EVERY en key (no English fallback leaks — 项7 切换补全)", () => {
    const enKeys = Object.keys(messages.en) as I18nKey[];
    const missingInZh = enKeys.filter((key) => !messages.zh[key as keyof typeof messages.zh]);
    expect(missingInZh, `zh missing keys: ${missingInZh.join(", ")}`).toEqual([]);
  });

  it("brand name is the corrected 'DeployAPI Tool' spelling in both locales (项5)", () => {
    expect(translate("en", "brand.name")).toBe("DeployAPI Tool");
    expect(translate("zh", "brand.name")).toBe("DeployAPI Tool");
  });

  it("tray/window i18n surfaces differ by locale (项6/9 跟随语言切换)", () => {
    // 项1(第2轮): EN 语法修正为「Built by」(由 deploy-api 构建)，不再是错误的「Built with」。
    expect(translate("en", "brand.builtWith")).toBe("Built by");
    expect(translate("zh", "brand.builtWith")).toBe("构建");
    expect(translate("en", "window.close")).toBe("close");
    expect(translate("zh", "window.close")).toBe("关闭");
  });

  it("brand built-label placement is locale-correct (项1 第2轮 · EN label 前置 / ZH label 后置)", () => {
    // EN「Built by 🌐 deploy-api」→ label 在 globe+name 之前；ZH「🌐 deploy-api 构建」→ label 在之后。
    expect(translate("en", "brand.builtPlacement")).toBe("before");
    expect(translate("zh", "brand.builtPlacement")).toBe("after");
  });

  // -------------------------------------------------------------------------
  // app-shell change 002-watch-retirement · TODO-C4 — i18n 死键清理 + 改名批 + 键集合一致
  // -------------------------------------------------------------------------

  it("en/zh key SETS are identical — no one-sided missing keys (change 002 · AC-4 键集合一致)", () => {
    // 契约：任一侧单边缺键 / 单边残留死键都是缺陷（zh 全覆盖测试只保 zh ⊇ en，此处双向相等）。
    const enKeys = Object.keys(messages.en).sort();
    const zhKeys = Object.keys(messages.zh).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it("watch-page dead keys are deleted from BOTH locales (change 002 · TODO-C4 死键清理)", () => {
    // 契约：监控页退役后 watch.title/watchedList/desc/testModel/enableRealRequest 与 nav.watch 全部退场。
    const deadKeys = [
      "nav.watch",
      "watch.title",
      "watch.desc",
      "watch.watchedList",
      "watch.testModel",
      "watch.enableRealRequest",
    ];
    for (const key of deadKeys) {
      expect(key in messages.en, `en.${key} must be deleted`).toBe(false);
      expect(key in messages.zh, `zh.${key} must be deleted`).toBe(false);
    }
  });

  it("watch.* live keys survive for their new consumers (settings 调度区 / Overview / 托盘)", () => {
    const liveKeys: I18nKey[] = [
      "watch.scheduler",
      "watch.probeInterval",
      "watch.probeCadence",
      "watch.timeout",
      "watch.notifyOnRecovery",
      "watch.runNow",
      "watch.pause",
      "watch.resume",
    ];
    for (const key of liveKeys) {
      expect(messages.en[key], `en.${key}`).toBeTruthy();
      expect(messages.zh[key], `zh.${key}`).toBeTruthy();
    }
  });

  it("key-level rename batch: zh drops 「监控」, en uses 'quota watch' wording (change 002 · AC-4 双语锚点)", () => {
    // zh：key 语境不再出现「监控」字样（改「额度关注」系）。
    const zhKeyLevel: I18nKey[] = [
      "common.watched",
      "overview.watchedKeys",
      "overview.keyWatchesShort",
      "overview.quotaWatched",
      "keys.testWatched",
      "table.watchKey",
      "table.unwatchKey",
    ];
    for (const key of zhKeyLevel) {
      expect(translate("zh", key), `zh.${key} must not contain 监控`).not.toContain("监控");
    }
    expect(translate("zh", "common.watched")).toBe("额度关注");
    expect(translate("zh", "overview.watchedKeys")).toBe("额度关注密钥");
    expect(translate("zh", "keys.testWatched")).toBe("测试关注分组");
    // en：key 语境走 "Quota watch" 系措辞、不留 "watched" 裸词（change-review P1-2 en 锚点）。
    expect(translate("en", "common.watched").toLowerCase()).toContain("quota watch");
    expect(translate("en", "overview.watchedKeys").toLowerCase()).toContain("quota watch");
    expect(translate("en", "table.watchKey").toLowerCase()).toContain("quota watch");
    expect(translate("en", "keys.testWatched")).toBe("Test watched groups");
    // group 级关注 / 探测文案不受影响（语义分家：group 仍可用 watch/监控措辞）。
    expect(translate("zh", "overview.watchedGroups")).toBe("监控分组");
    expect(translate("en", "overview.watchedGroups")).toBe("watched groups");
    expect(translate("zh", "groups.watched")).toBe("已关注");
  });

  it("relative-time + scheduler-section keys exist in both locales (change 002 TODO-C2 / settings 002 TODO-C1)", () => {
    const newKeys: I18nKey[] = [
      "time.justNow",
      "time.minutesAgo",
      "time.hoursAgo",
      "time.daysAgo",
      "table.lastValidity",
      "settings.watchScheduler",
      "settings.watchSchedulerHint",
      "settings.watchSchedulerNote",
      "events.noWatchedGroups",
    ];
    for (const key of newKeys) {
      expect(messages.en[key], `en.${key}`).toBeTruthy();
      expect(messages.zh[key], `zh.${key}`).toBeTruthy();
    }
    // {n} 占位在两侧都存在（formatRelativeTime 做替换）。
    expect(translate("en", "time.minutesAgo")).toContain("{n}");
    expect(translate("zh", "time.minutesAgo")).toContain("{n}");
  });

  // -------------------------------------------------------------------------
  // app-state change 011-event-log-system · TODO-S2 — events.* 目录 + formatEventMessage；
  // app-shell change 004-log-page-dashboard-slim · TODO-C7 — nav.logs / logs.* / settings.log* 键。
  // -------------------------------------------------------------------------

  it("the full events.* catalog exists in BOTH locales (change 011 · TODO-S2 键表)", () => {
    const eventKeys: I18nKey[] = [
      "events.snapshotLoaded",
      "events.snapshotFailed",
      "events.keyWatchOn",
      "events.keyWatchOff",
      "events.groupSwitched",
      "events.groupWatchOn",
      "events.groupWatchOff",
      "events.groupProbeConfigUpdated",
      "events.groupProbeKeySet",
      "events.groupRequestResult",
      "events.keyValidityResult",
      "events.applyPlanPrepared",
      "events.applyPlanPreparedRestart",
      "events.monitorPaused",
      "events.monitorResumed",
      "events.watchSettingsUpdated",
      "events.serverProfileUpdated",
      "events.clientPathUpdated",
      "events.noWatchedGroups",
      "events.watchedGroupTestFailed",
      "events.groupUnprobeable",
      "events.scheduledProbeFailed",
      "events.ratioUp",
      "events.ratioDown",
      "events.logCleared",
    ];
    for (const key of eventKeys) {
      expect(messages.en[key], `en.${key}`).toBeTruthy();
      expect(messages.zh[key], `zh.${key}`).toBeTruthy();
    }
    // 参数化键的占位在两侧都存在（formatEventMessage 做替换）。
    for (const locale of ["en", "zh"] as const) {
      expect(translate(locale, "events.ratioUp")).toContain("{group}");
      expect(translate(locale, "events.ratioUp")).toContain("{pct}");
      expect(translate(locale, "events.groupRequestResult")).toContain("{name}");
      expect(translate(locale, "events.snapshotFailed")).toContain("{kind}");
    }
  });

  it("logs-page + settings log-section keys exist in both locales (change 004 · TODO-C7)", () => {
    const newKeys: I18nKey[] = [
      "nav.logs",
      "logs.title",
      "logs.clear",
      "logs.count",
      "logs.empty",
      "logs.retentionTag",
      "settings.logSection",
      "settings.logMaxEntries",
      "settings.logMaxAgeDays",
      "settings.logRetentionNote",
    ];
    for (const key of newKeys) {
      expect(messages.en[key], `en.${key}`).toBeTruthy();
      expect(messages.zh[key], `zh.${key}`).toBeTruthy();
    }
    expect(translate("en", "nav.logs")).toBe("LOGS");
    expect(translate("zh", "nav.logs")).toBe("日志");
    // 保留策略 tag 的 {n}/{d} 占位在两侧都存在（LogsPage / SettingsPage 做替换）。
    expect(translate("en", "logs.retentionTag")).toContain("{n}");
    expect(translate("en", "logs.retentionTag")).toContain("{d}");
    expect(translate("zh", "logs.retentionTag")).toContain("{n}");
    expect(translate("zh", "logs.retentionTag")).toContain("{d}");
  });

  it("formatEventMessage interpolates {param} placeholders per locale (change 011 · TODO-S2 helper)", () => {
    const params = { group: "vip", old: 1, new: 2, pct: "100%" };
    expect(formatEventMessage("en", "events.ratioUp", params)).toBe("Group vip ratio ↑ 1 → 2 (100%).");
    expect(formatEventMessage("zh", "events.ratioUp", params)).toBe("分组 vip 倍率 ↑ 1 → 2（100%）。");
    // 无参键原样返回模板。
    expect(formatEventMessage("en", "events.monitorPaused")).toBe("Monitor paused.");
    expect(formatEventMessage("zh", "events.monitorPaused")).toBe("监控已暂停。");
  });

  it("formatEventMessage falls back to the raw key on a missing catalog entry (防崩兼容旧持久化键)", () => {
    expect(formatEventMessage("en", "events.someRenamedLegacyKey")).toBe("events.someRenamedLegacyKey");
    expect(formatEventMessage("zh", "events.someRenamedLegacyKey", { x: 1 })).toBe(
      "events.someRenamedLegacyKey",
    );
  });

  it("formatEventMessage keeps unmatched placeholders visible when a param is missing (可诊断、不静默)", () => {
    expect(formatEventMessage("en", "events.groupRequestResult", { name: "k1" })).toBe(
      "k1 group request: {status}.",
    );
  });
});
