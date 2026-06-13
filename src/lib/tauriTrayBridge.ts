import { isTauriRuntime } from "./runtime";

export const trayActionEventName = "tray-action";

export type TrayAction = "open_panel" | "refresh" | "test_watched" | "pause_resume";

export interface TrayActionHandlers {
  openPanel: () => void;
  refresh: () => void;
  testWatched: () => void;
  togglePause: () => void;
}

export type UnlistenTrayActions = () => void;

const noop: UnlistenTrayActions = () => {};

const trayActions = new Set<TrayAction>([
  "open_panel",
  "refresh",
  "test_watched",
  "pause_resume",
]);

export const isTrayAction = (value: unknown): value is TrayAction =>
  typeof value === "string" && trayActions.has(value as TrayAction);

export const handleTrayAction = (action: unknown, handlers: TrayActionHandlers): boolean => {
  if (!isTrayAction(action)) return false;

  switch (action) {
    case "open_panel":
      handlers.openPanel();
      return true;
    case "refresh":
      handlers.refresh();
      return true;
    case "test_watched":
      handlers.testWatched();
      return true;
    case "pause_resume":
      handlers.togglePause();
      return true;
  }
};

export const listenToTauriTrayActions = async (
  handlers: TrayActionHandlers,
): Promise<UnlistenTrayActions> => {
  if (!isTauriRuntime()) return noop;

  const { listen } = await import("@tauri-apps/api/event");
  return listen<string>(trayActionEventName, (event) => {
    handleTrayAction(event.payload, handlers);
  });
};
