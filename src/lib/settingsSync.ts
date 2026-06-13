import { isTauriRuntime } from "./runtime";

export const settingsChangedEventName = "settings-changed";
export const settingsChangedStorageKey = "deploy-newapi-tool.settings.changed";
export const settingsFlushRequestEventName = "settings-flush-request";
export const settingsFlushAckEventName = "settings-flush-ack";

interface SettingsFlushRequestPayload {
  requestId: string;
}

interface SettingsFlushAckPayload {
  requestId: string;
  windowLabel: string;
}

const changeStamp = () => `${Date.now()}:${Math.random().toString(36).slice(2)}`;
const flushRequestId = () => `flush-${changeStamp().replace(/[^a-zA-Z0-9_-]/g, "-")}`;

export const publishSettingsChanged = (): void => {
  const stamp = changeStamp();

  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(settingsChangedStorageKey, stamp);
    } catch {
      // Event broadcast is best-effort; the persisted settings write already happened.
    }
  }

  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ emit }) => emit(settingsChangedEventName, stamp))
      .catch((error: unknown) => console.warn("Failed to emit settings change.", error));
  }
};

export const subscribeSettingsChanged = (onChanged: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};

  const onStorage = (event: StorageEvent) => {
    if (event.key === settingsChangedStorageKey && event.newValue) {
      onChanged();
    }
  };
  window.addEventListener("storage", onStorage);

  let unlistenTauri = () => {};
  let active = true;
  if (isTauriRuntime()) {
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>(settingsChangedEventName, () => {
          onChanged();
        }),
      )
      .then((unlisten) => {
        if (!active) {
          unlisten();
          return;
        }
        unlistenTauri = unlisten;
      })
      .catch((error: unknown) => console.warn("Failed to listen for settings change.", error));
  }

  return () => {
    active = false;
    window.removeEventListener("storage", onStorage);
    unlistenTauri();
  };
};

export const subscribeSettingsFlushRequests = (flush: () => Promise<void>): (() => void) => {
  if (!isTauriRuntime()) return () => {};

  let unlistenTauri = () => {};
  let active = true;
  void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/window")])
    .then(async ([eventApi, windowApi]) => {
      const currentWindow = windowApi.getCurrentWindow();
      return eventApi.listen<SettingsFlushRequestPayload>(settingsFlushRequestEventName, (event) => {
        const requestId = event.payload?.requestId;
        if (!requestId) return;

        void flush()
          .then(() =>
            eventApi.emit(settingsFlushAckEventName, {
              requestId,
              windowLabel: currentWindow.label,
            } satisfies SettingsFlushAckPayload),
          )
          .catch((error: unknown) => {
            console.warn("Failed to flush settings for quit.", error);
          });
      });
    })
    .then((unlisten) => {
      if (!active) {
        unlisten();
        return;
      }
      unlistenTauri = unlisten;
    })
    .catch((error: unknown) => console.warn("Failed to listen for settings flush.", error));

  return () => {
    active = false;
    unlistenTauri();
  };
};

export const requestSettingsFlush = async (timeoutMs = 1_000): Promise<void> => {
  if (!isTauriRuntime()) return;

  const [{ emit, listen }, { getAllWindows }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/window"),
  ]);
  const expectedLabels: Set<string> = new Set(
    (await getAllWindows()).map((windowItem) => windowItem.label).filter((label) => label === "main" || label === "tray"),
  );
  if (expectedLabels.size === 0) return;

  const requestId = flushRequestId();
  const receivedLabels = new Set<string>();

  await new Promise<void>((resolve) => {
    let settled = false;
    let unlistenTauri = () => {};
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unlistenTauri();
      resolve();
    };
    const timeout = window.setTimeout(finish, timeoutMs);

    void listen<SettingsFlushAckPayload>(settingsFlushAckEventName, (event) => {
      if (event.payload?.requestId !== requestId) return;
      if (expectedLabels.has(event.payload.windowLabel)) {
        receivedLabels.add(event.payload.windowLabel);
      }
      if (receivedLabels.size >= expectedLabels.size) {
        finish();
      }
    })
      .then((unlisten) => {
        if (settled) {
          unlisten();
          return;
        }
        unlistenTauri = unlisten;
        void emit(settingsFlushRequestEventName, { requestId } satisfies SettingsFlushRequestPayload).catch(
          (error: unknown) => {
            console.warn("Failed to emit settings flush request.", error);
            finish();
          },
        );
      })
      .catch((error: unknown) => {
        console.warn("Failed to request settings flush.", error);
        finish();
      });
  });
};
