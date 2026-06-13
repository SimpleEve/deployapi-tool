import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 跨窗口 locale 同步桥契约（项6/V9：主窗切中文 → 托盘窗实时跟随）。
 *
 * node 环境无 window/localStorage——本测试装一个最小 window + localStorage + 事件分发桩，
 * 覆盖**非 Tauri 通道**（localStorage 持久化 + storage 事件），这是可确定性单测的契约面。
 * Tauri emit/listen 通道在真机由 emit→listen 验证（见 main.rs + useTauriTrayBridge 既有约定）。
 */

type Listener = (event: { key: string | null; newValue: string | null }) => void;

class FakeStorage {
  private map = new Map<string, string>();
  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  clear() {
    this.map.clear();
  }
}

const installFakeWindow = () => {
  const listeners = new Set<Listener>();
  const storage = new FakeStorage();
  const win = {
    localStorage: storage,
    addEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.add(cb);
    },
    removeEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.delete(cb);
    },
    // 模拟另一窗口写入触发的 storage 事件分发。
    dispatchStorage: (key: string, newValue: string | null) => {
      for (const cb of listeners) cb({ key, newValue });
    },
  };
  (globalThis as unknown as { window: typeof win }).window = win;
  return win;
};

const clearWindow = () => {
  delete (globalThis as unknown as { window?: unknown }).window;
};

describe("localeBridge (cross-window locale sync — 项6/V9)", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    clearWindow();
  });

  it("readStoredLocale: 默认 en；存了 zh 则读回 zh（托盘窗挂载取一致初值）", async () => {
    const win = installFakeWindow();
    const { readStoredLocale, localeStorageKey } = await import("../lib/localeBridge");
    expect(readStoredLocale()).toBe("en");
    win.localStorage.setItem(localeStorageKey, "zh");
    expect(readStoredLocale()).toBe("zh");
  });

  it("readStoredLocale: 非法值回退默认 en", async () => {
    const win = installFakeWindow();
    const { readStoredLocale, localeStorageKey } = await import("../lib/localeBridge");
    win.localStorage.setItem(localeStorageKey, "fr");
    expect(readStoredLocale()).toBe("en");
  });

  it("publishLocale: 写入 localStorage（持久化给另一窗口的初值）", async () => {
    const win = installFakeWindow();
    const { publishLocale, readStoredLocale } = await import("../lib/localeBridge");
    publishLocale("zh");
    expect(readStoredLocale()).toBe("zh");
  });

  it("subscribeLocale: 另一窗口写入触发 storage 事件 → 回调收到新 locale", async () => {
    const win = installFakeWindow();
    const { subscribeLocale, localeStorageKey } = await import("../lib/localeBridge");
    const received: string[] = [];
    const unsubscribe = subscribeLocale((locale) => received.push(locale));

    win.dispatchStorage(localeStorageKey, "zh");
    win.dispatchStorage(localeStorageKey, "en");
    // 非法值不应触发回调。
    win.dispatchStorage(localeStorageKey, "xx");
    // 无关 key 不应触发回调。
    win.dispatchStorage("other-key", "zh");

    expect(received).toEqual(["zh", "en"]);
    unsubscribe();
    win.dispatchStorage(localeStorageKey, "zh");
    expect(received).toEqual(["zh", "en"]); // 退订后不再收到。
  });

  it("SSR/无 window：所有 API 安全降级，不抛错", async () => {
    clearWindow();
    const { readStoredLocale, publishLocale, subscribeLocale } = await import("../lib/localeBridge");
    expect(readStoredLocale()).toBe("en");
    expect(() => publishLocale("zh")).not.toThrow();
    const unsub = subscribeLocale(() => {});
    expect(() => unsub()).not.toThrow();
  });
});
