import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";

type Listener = (event: Event) => void;

const installFakeWindow = () => {
  const listeners = new Map<string, Set<Listener>>();
  const win = {
    addEventListener: (type: string, cb: Listener) => {
      const set = listeners.get(type) ?? new Set<Listener>();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, cb: Listener) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (event: Event) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event);
      return true;
    },
  };
  (globalThis as unknown as { window: typeof win }).window = win;
  return win;
};

const clearWindow = () => {
  delete (globalThis as unknown as { window?: unknown }).window;
};

describe("runtimeStateSync", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    clearWindow();
  });

  it("publishes a cloned runtime state to subscribers in the current webview", async () => {
    installFakeWindow();
    const state = createMockDeployNewApiState();
    state.keys[0].name = "main-window-value";
    const received: string[] = [];
    const { publishRuntimeStateChanged, subscribeRuntimeStateChanged } = await import("../lib/runtimeStateSync");
    const unsubscribe = subscribeRuntimeStateChanged((nextState) => {
      received.push(nextState.keys[0].name);
      nextState.keys[0].name = "mutated-by-subscriber";
    });

    publishRuntimeStateChanged(state);

    expect(received).toEqual(["main-window-value"]);
    expect(state.keys[0].name).toBe("main-window-value");
    unsubscribe();
  });

  it("lets a tray view request the latest runtime state from the main view", async () => {
    installFakeWindow();
    const state = createMockDeployNewApiState();
    state.probeResults = {
      "claude-prod": {
        groupId: "claude-prod",
        probeKeyId: "key_claude_prod_main",
        attribution: "healthy",
        dim1: { valid: true, availableModels: ["claude-3-5-haiku-latest"], latencyMs: 50 },
        dim2: {
          connected: true,
          status: 200,
          latencyMs: 70,
          model: "claude-3-5-haiku-latest",
        },
        checkedAt: "2026-06-04T10:00:00.000Z",
        latencyMs: 120,
        message: "reachable",
      },
    };
    const received: string[] = [];
    const {
      publishRuntimeStateChanged,
      requestRuntimeStateSnapshot,
      subscribeRuntimeStateChanged,
      subscribeRuntimeStateRequests,
    } = await import("../lib/runtimeStateSync");
    const unsubscribeChanged = subscribeRuntimeStateChanged((nextState) => {
      received.push(nextState.probeResults["claude-prod"]?.attribution ?? "missing");
    });
    const unsubscribeRequests = subscribeRuntimeStateRequests(() => {
      publishRuntimeStateChanged(state);
    });

    requestRuntimeStateSnapshot();

    expect(received).toEqual(["healthy"]);
    unsubscribeChanged();
    unsubscribeRequests();
  });
});
