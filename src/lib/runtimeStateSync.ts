import type { DeployToolState } from "./models";
import { isTauriRuntime } from "./runtime";

export const runtimeStateChangedEventName = "runtime-state-changed";
export const runtimeStateRequestEventName = "runtime-state-request";
const runtimeStateChannelName = "deploy-newapi-tool.runtime-state";
const runtimeStateRequestChannelName = "deploy-newapi-tool.runtime-state.request";

export interface RuntimeStatePayload {
  state: DeployToolState;
  publishedAt: string;
}

export interface RuntimeStateRequestPayload {
  requestId: string;
  requestedAt: string;
}

const cloneState = (state: DeployToolState): DeployToolState =>
  structuredClone(state) as DeployToolState;

const isRuntimeStatePayload = (value: unknown): value is RuntimeStatePayload =>
  typeof value === "object" &&
  value !== null &&
  "state" in value &&
  "publishedAt" in value &&
  typeof (value as RuntimeStatePayload).publishedAt === "string";

const isRuntimeStateRequestPayload = (value: unknown): value is RuntimeStateRequestPayload =>
  typeof value === "object" &&
  value !== null &&
  "requestId" in value &&
  "requestedAt" in value &&
  typeof (value as RuntimeStateRequestPayload).requestId === "string" &&
  typeof (value as RuntimeStateRequestPayload).requestedAt === "string";

const runtimeStateRequestId = () =>
  `runtime-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const publishRuntimeStateChanged = (state: DeployToolState): void => {
  const payload: RuntimeStatePayload = {
    state: cloneState(state),
    publishedAt: new Date().toISOString(),
  };

  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(runtimeStateChannelName);
    channel.postMessage(payload);
    channel.close();
  }

  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent(runtimeStateChangedEventName, { detail: payload }));
  }

  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ emit }) => emit(runtimeStateChangedEventName, payload))
      .catch((error: unknown) => console.warn("Failed to emit runtime state change.", error));
  }
};

export const requestRuntimeStateSnapshot = (): void => {
  const payload: RuntimeStateRequestPayload = {
    requestId: runtimeStateRequestId(),
    requestedAt: new Date().toISOString(),
  };

  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(runtimeStateRequestChannelName);
    channel.postMessage(payload);
    channel.close();
  }

  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent(runtimeStateRequestEventName, { detail: payload }));
  }

  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ emit }) => emit(runtimeStateRequestEventName, payload))
      .catch((error: unknown) => console.warn("Failed to request runtime state.", error));
  }
};

export const subscribeRuntimeStateChanged = (
  onChanged: (state: DeployToolState) => void,
): (() => void) => {
  if (typeof window === "undefined") return () => {};

  const emitChanged = (payload: unknown) => {
    if (!isRuntimeStatePayload(payload)) return;
    onChanged(cloneState(payload.state));
  };

  let channel: BroadcastChannel | undefined;
  const onMessage = (event: MessageEvent<unknown>) => {
    emitChanged(event.data);
  };
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(runtimeStateChannelName);
    channel.addEventListener("message", onMessage);
  }

  const onWindowEvent = (event: Event) => {
    emitChanged((event as CustomEvent<unknown>).detail);
  };
  window.addEventListener(runtimeStateChangedEventName, onWindowEvent);

  let unlistenTauri = () => {};
  let active = true;
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<RuntimeStatePayload>(runtimeStateChangedEventName, (event) => {
          emitChanged(event.payload);
        }),
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        unlistenTauri = unlisten;
      })
      .catch((error: unknown) => console.warn("Failed to listen for runtime state change.", error));
  }

  return () => {
    active = false;
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    window.removeEventListener(runtimeStateChangedEventName, onWindowEvent);
    unlistenTauri();
  };
};

export const subscribeRuntimeStateRequests = (onRequest: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};

  const emitRequest = (payload: unknown) => {
    if (!isRuntimeStateRequestPayload(payload)) return;
    onRequest();
  };

  let channel: BroadcastChannel | undefined;
  const onMessage = (event: MessageEvent<unknown>) => {
    emitRequest(event.data);
  };
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(runtimeStateRequestChannelName);
    channel.addEventListener("message", onMessage);
  }

  const onWindowEvent = (event: Event) => {
    emitRequest((event as CustomEvent<unknown>).detail);
  };
  window.addEventListener(runtimeStateRequestEventName, onWindowEvent);

  let unlistenTauri = () => {};
  let active = true;
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<RuntimeStateRequestPayload>(runtimeStateRequestEventName, (event) => {
          emitRequest(event.payload);
        }),
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        unlistenTauri = unlisten;
      })
      .catch((error: unknown) => console.warn("Failed to listen for runtime state requests.", error));
  }

  return () => {
    active = false;
    channel?.removeEventListener("message", onMessage);
    channel?.close();
    window.removeEventListener(runtimeStateRequestEventName, onWindowEvent);
    unlistenTauri();
  };
};
