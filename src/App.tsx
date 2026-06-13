import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GroupsPage,
  KeysPage,
  LogsPage,
  OverviewPage,
  SettingsPage,
} from "./components/Pages";
import { TipTicker } from "./components/TipTicker";
import { TrayPanel } from "./components/TrayPanel";
import { BrandLink, Dot, PlayPauseButton, StatusIcon, WindowControls } from "./components/ui";
import logoShortUrl from "./assets/logo-short.png";
import { useDeployToolState, useDeployToolStateService } from "./hooks/useDeployToolState";
import { useTauriTrayBridge } from "./hooks/useTauriTrayBridge";
import { publishLocale, readStoredLocale, subscribeLocale } from "./lib/localeBridge";
import { isTauriRuntime } from "./lib/runtime";
import {
  publishRuntimeStateChanged,
  requestRuntimeStateSnapshot,
  subscribeRuntimeStateChanged,
  subscribeRuntimeStateRequests,
} from "./lib/runtimeStateSync";
import {
  requestSettingsFlush,
  subscribeSettingsChanged,
  subscribeSettingsFlushRequests,
} from "./lib/settingsSync";
import { translate, type I18nKey, type Locale, type ThemeMode } from "./lib/i18n";
import type { WatchConfig } from "./lib/models";
import { resolveHomeConfigPaths, type SupportedPlatform } from "./lib/platformPaths";
import type { StateServiceOptions } from "./lib/stateService";
import { loadTips, type TipEntry } from "./lib/tips";

type PageId = "overview" | "keys" | "groups" | "logs" | "settings";

// 客户端注入入口先隐藏：主窗保留查看/监控相关页，日志与设置键位前移。
export const pages: Array<{ id: PageId; labelKey: I18nKey; key: string }> = [
  { id: "overview", labelKey: "nav.overview", key: "1" },
  { id: "keys", labelKey: "nav.keys", key: "2" },
  { id: "groups", labelKey: "nav.groups", key: "3" },
  { id: "logs", labelKey: "nav.logs", key: "4" },
  { id: "settings", labelKey: "nav.settings", key: "5" },
];

const detectPlatform = (): SupportedPlatform => {
  const platform = globalThis.navigator?.platform?.toLowerCase() ?? "";
  if (platform.includes("win")) return "win32";
  if (platform.includes("mac")) return "darwin";
  return "linux";
};

const displayHomeDirFor = (platform: SupportedPlatform) => (platform === "win32" ? "%USERPROFILE%" : "~");

const promoUrl = import.meta.env.VITE_PROMO_URL ?? "https://deploy-api.com";
const promoLabel = import.meta.env.VITE_PROMO_LABEL ?? "deploy-api";

const isTrayView = () => new URLSearchParams(globalThis.location?.search ?? "").get("tray") === "1";
const TRAY_WINDOW_WIDTH = 360;
const TRAY_WINDOW_MIN_HEIGHT = 120;
const TRAY_WINDOW_MAX_HEIGHT = 550;

const clampTrayWindowHeight = (height: number) =>
  Math.min(TRAY_WINDOW_MAX_HEIGHT, Math.max(TRAY_WINDOW_MIN_HEIGHT, Math.ceil(height)));

const syncTrayWindowSize = async (height: number) => {
  if (!isTauriRuntime()) return;

  const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
  const currentWindow = getCurrentWindow();
  if (currentWindow.label !== "tray") return;
  await currentWindow.setSize(new LogicalSize(TRAY_WINDOW_WIDTH, clampTrayWindowHeight(height)));
};

const syncTrayWindowSizeFromDom = async () => {
  const shell = document.querySelector<HTMLElement>(".tray-shell");
  if (!shell) return;
  const rectHeight = shell.getBoundingClientRect().height;
  await syncTrayWindowSize(Math.max(rectHeight, shell.scrollHeight));
};

const runCurrentWindowAction = async (action: "close" | "minimize") => {
  if (!isTauriRuntime()) return;

  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const currentWindow = getCurrentWindow();
  if (action === "close") await currentWindow.hide();
  if (action === "minimize") await currentWindow.minimize();
};

const focusMainWindow = async () => {
  if (!isTauriRuntime()) return;

  const { getAllWindows, getCurrentWindow } = await import("@tauri-apps/api/window");
  const mainWindow = (await getAllWindows()).find((windowItem) => windowItem.label === "main");
  if (mainWindow) {
    await mainWindow.unminimize();
    await mainWindow.show();
    await mainWindow.setFocus();
  }

  const currentWindow = getCurrentWindow();
  if (currentWindow.label === "tray") {
    await currentWindow.hide();
  }
};

const quitApp = async (flushLocalSettings: () => Promise<void>) => {
  await flushLocalSettings();
  if (!isTauriRuntime()) return;

  await requestSettingsFlush();
  await flushLocalSettings();
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("quit_app");
};

export default function App() {
  const [page, setPage] = useState<PageId>("overview");
  const [theme, setTheme] = useState<ThemeMode>("dark");
  const [locale, setLocale] = useState<Locale>(readStoredLocale);
  const [tips, setTips] = useState<TipEntry[]>([]);
  // 启动恢复完成前禁止落盘——否则挂载时的 setUiPreferences 会用 mock 默认覆盖已存切片（竞态）。
  const readyToPersistRef = useRef(false);
  const paths = useMemo(() => {
    const platform = detectPlatform();
    return resolveHomeConfigPaths({
      platform,
      homeDir: displayHomeDirFor(platform),
      now: new Date("2026-06-04T10:20:30.000Z"),
    });
  }, []);
  const serviceOptions = useMemo<StateServiceOptions>(() => ({ paths }), [paths]);
  const service = useDeployToolStateService(serviceOptions);
  const state = useDeployToolState(service);
  const summary = useMemo(() => service.getSummary(), [service, state]);
  const openPanel = useCallback(() => {
    setPage("overview");
    void focusMainWindow();
  }, []);
  const t = useCallback((key: I18nKey) => translate(locale, key), [locale]);
  // 主窗切语言 → 本地 set + 跨窗口广播（托盘窗实时跟随，项6/V9）。
  const changeLocale = useCallback((next: Locale) => {
    setLocale(next);
    publishLocale(next);
  }, []);
  const togglePause = useCallback(() => {
    service.pauseMonitor(!service.getSnapshot().watch.paused);
  }, [service]);
  const trayActionHandlers = useMemo(
    () => ({
      openPanel,
      refresh: service.refresh,
      testWatched: service.testWatchedGroupConnectivity,
      togglePause,
    }),
    [openPanel, service, togglePause],
  );

  useTauriTrayBridge(trayActionHandlers);

  useEffect(() => {
    let cancelled = false;
    void loadTips().then((loadedTips) => {
      if (!cancelled) setTips(loadedTips);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => subscribeSettingsFlushRequests(service.flushSettings), [service]);

  useEffect(() => {
    if (!isTrayView() || !isTauriRuntime()) return undefined;

    const shell = document.querySelector<HTMLElement>(".tray-shell");
    if (!shell) return undefined;

    let frame = 0;
    let lastHeight = 0;
    const measure = () => {
      frame = 0;
      const nextHeight = clampTrayWindowHeight(
        Math.max(shell.getBoundingClientRect().height, shell.scrollHeight),
      );
      if (nextHeight === lastHeight) return;
      lastHeight = nextHeight;
      void syncTrayWindowSize(nextHeight).catch(() => undefined);
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(shell);
    window.addEventListener("focus", schedule);
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", schedule);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    if (!isTrayView() || !isTauriRuntime()) return undefined;
    const frame = window.requestAnimationFrame(() => {
      void syncTrayWindowSizeFromDom().catch(() => undefined);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [locale, state, summary]);

  // 订阅跨窗口 locale 变更：托盘窗收到主窗广播即切换；主窗也订阅以保持多窗一致（项6/V9）。
  useEffect(() => subscribeLocale(setLocale), []);

  // Tray is a separate webview with its own service instance. Rehydrate it when the main window persists settings.
  useEffect(() => {
    if (!isTrayView()) return () => {};

    let restoring = false;
    return subscribeSettingsChanged(() => {
      if (restoring) return;
      restoring = true;
      void service.restoreFromStore().finally(() => {
        restoring = false;
      });
    });
  }, [service]);

  useEffect(() => {
    if (isTrayView()) return () => {};
    publishRuntimeStateChanged(service.getSnapshot());
    const unsubscribeState = service.subscribe((nextState) => {
      publishRuntimeStateChanged(nextState);
    });
    const unsubscribeRequests = subscribeRuntimeStateRequests(() => {
      publishRuntimeStateChanged(service.getSnapshot());
    });
    return () => {
      unsubscribeState();
      unsubscribeRequests();
    };
  }, [service]);

  useEffect(() => {
    if (!isTrayView()) return () => {};
    const unsubscribe = subscribeRuntimeStateChanged((nextState) => {
      service.replaceStateFromPeer(nextState);
    });
    const timers = [0, 100, 500].map((delay) =>
      window.setTimeout(() => {
        requestRuntimeStateSnapshot();
      }, delay),
    );
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      unsubscribe();
    };
  }, [service]);

  // 启动恢复持久化设置 → 套 theme/locale → 首次真实读快照探活（fix 设置不持久化 + change 001 · TODO-C1）。
  // 次序关键：先 restore（用恢复出的连接配置/UI 偏好覆盖 mock 默认），再 loadFromServer（用恢复后的连接探活）。
  // service 仅在其构造依赖（initialState/now/paths）变化时重建——届时重新恢复+拉一次，符合预期。
  useEffect(() => {
    let cancelled = false;
    readyToPersistRef.current = false;
    void service.restoreFromStore().then((result) => {
      if (cancelled) return;
      // 恢复出（或首启时 App 当前的）UI 偏好——恢复成功用切片值，首启回落 App 初值
      // （theme 默认 dark；locale 来自 localeBridge 快路径 readStoredLocale）。
      const nextTheme = result.restored ? result.ui.theme : theme;
      const nextLocale = result.restored ? result.ui.language : locale;
      if (result.restored) {
        setTheme(nextTheme);
        setLocale(nextLocale);
      }
      // 把解析出的 UI 偏好喂进 service（确保切片记录正确的 language，含首启 zh 场景），并允许后续落盘。
      readyToPersistRef.current = true;
      service.setUiPreferences({ theme: nextTheme, language: nextLocale });
      void service.loadFromServer();
    });
    return () => {
      cancelled = true;
    };
    // 仅依赖 service：theme/locale 初值在 effect 内读取一次作首启回落，无需作依赖（重建只随 service）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service]);

  // theme/locale 变更 → 同步进 service 并落盘（UI 偏好也是持久化切片的一部分）。
  // 恢复完成前（readyToPersist=false）只更新内存偏好、不落盘，避免 mock 默认覆盖已存切片。
  useEffect(() => {
    if (readyToPersistRef.current) {
      service.setUiPreferences({ theme, language: locale });
    }
  }, [service, theme, locale]);

  // 监控调度回路（slice D 落地）：全局读快照 + 关注分组探测的自动节奏；paused 总闸在 cycle 内判定。
  // 仅主窗实例启动——托盘窗是独立 service 实例，双跑会双倍自动请求/额度消耗。
  useEffect(() => {
    if (isTrayView()) return undefined;
    service.startMonitorScheduler();
    return () => service.stopMonitorScheduler();
  }, [service]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, [data-terminal-control]")) return;
      // 数字键直达：直接以 pages 表为真源匹配（test 011 P2-①：去掉与 pages 平行的键位字面量
      // 上界——加/删页面零漂移，find 本身即范围判定）。
      const numberedPage = pages.find((item) => item.key === event.key);
      if (numberedPage) setPage(numberedPage.id);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const pageProps = {
    state,
    summary,
    paths,
    locale,
    theme,
    t,
    onToggleWatch: service.toggleWatch,
    onTestKey: service.testKeyValidity,
    onTestRequest: service.testGroupConnectivity,
    onTestGroupProbe: service.testGroupProbe,
    onRefresh: service.refresh,
    onQuickTest: service.testWatchedGroupConnectivity,
    onTogglePause: togglePause,
    onUpdateWatch: (patch: Partial<WatchConfig>) => service.updateWatchConfig(patch),
    // 分组关注 / 探针配置三 intents（app-shell change 001-group-watch-ui · TODO-C1）→ app-state/006 同名 intents。
    onToggleGroupWatch: (groupId: string) => service.toggleGroupWatch(groupId),
    onUpdateGroupWatchConfig: service.updateGroupWatchConfig,
    onSetGroupProbeKey: service.setGroupProbeKey,
    onUpdateServer: service.updateServerProfile,
    // 日志页清空意图（app-shell change 004 · TODO-C1/C6）→ app-state/011 clearEventLog。
    onClearEventLog: service.clearEventLog,
    onThemeChange: setTheme,
    onLocaleChange: changeLocale,
    // settings 连接配置区句柄（fork A：表单层 store→updateServerProfile→loadFromServer）。
    // credential 省略 → ConnectionSettings 默认用真实 credentialStore 单例。
    service,
  };

  if (isTrayView()) {
    return (
      <TrayPanel
        state={state}
        summary={summary}
        logoUrl={logoShortUrl}
        t={t}
        onRefresh={service.refresh}
        onQuitApp={() => void quitApp(service.flushSettings)}
      />
    );
  }

  const brandName = t("brand.name");

  return (
      <main className="win" aria-label={brandName}>
        <nav className="statusline" aria-label="Main navigation" data-tauri-drag-region>
          <div className="brandmark" aria-label={brandName} data-tauri-drag-region>
            <img src={logoShortUrl} alt="" data-tauri-drag-region />
            <span data-tauri-drag-region>{brandName}</span>
          </div>
          {pages.map((item) => (
            <button
              className={page === item.id ? "seg on" : "seg"}
              key={item.id}
              onClick={() => setPage(item.id)}
              type="button"
            >
              <span className="num">{item.key}</span>
              {t(item.labelKey)}
            </button>
          ))}
          <div className="sp" data-tauri-drag-region />
          <WindowControls
            onMinimize={() => void runCurrentWindowAction("minimize")}
            onClose={() => void runCurrentWindowAction("close")}
            minimizeLabel={t("window.minimize")}
            closeLabel={t("window.close")}
          />
        </nav>

        {page === "overview" ? <OverviewPage {...pageProps} /> : null}
        {page === "keys" ? <KeysPage {...pageProps} /> : null}
        {page === "groups" ? <GroupsPage {...pageProps} /> : null}
        {page === "logs" ? <LogsPage {...pageProps} /> : null}
        {page === "settings" ? <SettingsPage {...pageProps} /> : null}

        <div className="hints">
          <TipTicker tips={tips} locale={locale} />
          <span className="sp" />
          <span className="bottom-info">
            <Dot
              tone={
                summary.connectivity.fail
                  ? "red"
                  : summary.connectivity.warn || summary.connectivity.unknown
                    ? "amber"
                    : "green"
              }
            />
            <b>{summary.connectivity.ok}/{summary.watchedGroups} {t("status.reqOk")}</b>
          </span>
          <span className="bottom-info">
            <StatusIcon
              paused={state.watch.paused}
              label={state.watch.paused ? t("status.paused") : t("status.live")}
            />
            <PlayPauseButton
              paused={state.watch.paused}
              onToggle={togglePause}
              pauseLabel={t("watch.pause")}
              resumeLabel={t("watch.resume")}
            />
          </span>
          <BrandLink
            url={promoUrl}
            name={promoLabel}
            builtLabel={t("brand.builtWith")}
            builtPlacement={t("brand.builtPlacement") as "before" | "after"}
          />
        </div>
      </main>
  );
}
