import { defaultLocale, type Locale } from "./i18n";
import { isTauriRuntime } from "./runtime";

/**
 * 跨窗口 locale 同步桥（主窗 ↔ 托盘窗，change · 9项修正 项6/V9）。
 *
 * 托盘是独立 webview（index.html?tray=1），有自己的 React `locale` state，
 * 默认 en——主窗切中文托盘仍英文。本桥用两条通道把 locale 同步过去：
 *   1. localStorage：同源持久化，托盘窗 **挂载时** 读到主窗最近写入的初值。
 *   2. Tauri event（emit 到所有窗口）：**实时** 推送，主窗一切语言托盘立即跟随。
 * 非 Tauri（浏览器/测试）只走 localStorage + window `storage` 事件，零依赖、可单测。
 */

export const localeEventName = "locale-changed";
export const localeStorageKey = "deploy-newapi-tool.locale";

const isLocale = (value: unknown): value is Locale => value === "en" || value === "zh";

/** 读初值：localStorage > defaultLocale。供两窗口挂载时取一致起点。 */
export const readStoredLocale = (): Locale => {
  if (typeof window === "undefined") return defaultLocale;
  try {
    const stored = window.localStorage.getItem(localeStorageKey);
    if (isLocale(stored)) return stored;
  } catch {
    // localStorage 不可用（隐私模式等）→ 回退默认。
  }
  return defaultLocale;
};

/** 写入并广播 locale 变更。主窗切语言时调用。 */
export const publishLocale = (locale: Locale): void => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(localeStorageKey, locale);
  } catch {
    // 忽略持久化失败，仍尝试事件广播。
  }
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ emit }) => emit(localeEventName, locale))
      .catch((error: unknown) => console.warn("Failed to emit locale change.", error));
  }
};

/**
 * 订阅 locale 变更。托盘窗（及主窗）挂载时调用，收到变更即 setLocale。
 * 返回取消订阅函数。
 */
export const subscribeLocale = (onLocale: (locale: Locale) => void): (() => void) => {
  if (typeof window === "undefined") return () => {};

  // 浏览器/测试：同源 storage 事件（跨标签）。
  const onStorage = (event: StorageEvent) => {
    if (event.key === localeStorageKey && isLocale(event.newValue)) {
      onLocale(event.newValue);
    }
  };
  window.addEventListener("storage", onStorage);

  let unlistenTauri = () => {};
  let active = true;
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>(localeEventName, (event) => {
          if (isLocale(event.payload)) onLocale(event.payload);
        }),
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        unlistenTauri = unlisten;
      })
      .catch((error: unknown) => console.warn("Failed to listen for locale change.", error));
  }

  return () => {
    active = false;
    window.removeEventListener("storage", onStorage);
    unlistenTauri();
  };
};
