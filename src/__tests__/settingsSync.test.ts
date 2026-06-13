import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (event: { key: string | null; newValue: string | null }) => void;

class FakeStorage {
  private map = new Map<string, string>();

  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const installFakeWindow = () => {
  const listeners = new Set<Listener>();
  const win = {
    localStorage: new FakeStorage(),
    addEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.add(cb);
    },
    removeEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.delete(cb);
    },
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

describe("settingsSync", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    clearWindow();
  });

  it("publishSettingsChanged writes a browser stamp for another window to observe", async () => {
    const win = installFakeWindow();
    const { publishSettingsChanged, settingsChangedStorageKey } = await import("../lib/settingsSync");

    publishSettingsChanged();

    expect(win.localStorage.getItem(settingsChangedStorageKey)).toBeTruthy();
  });

  it("subscribeSettingsChanged receives cross-window storage events and can unsubscribe", async () => {
    const win = installFakeWindow();
    const { subscribeSettingsChanged, settingsChangedStorageKey } = await import("../lib/settingsSync");
    let calls = 0;
    const unsubscribe = subscribeSettingsChanged(() => {
      calls += 1;
    });

    win.dispatchStorage(settingsChangedStorageKey, "1");
    win.dispatchStorage("other-key", "2");

    expect(calls).toBe(1);
    unsubscribe();
    win.dispatchStorage(settingsChangedStorageKey, "3");
    expect(calls).toBe(1);
  });
});
