import { useEffect } from "react";
import { listenToTauriTrayActions, type TrayActionHandlers } from "../lib/tauriTrayBridge";

export const useTauriTrayBridge = (handlers: TrayActionHandlers) => {
  useEffect(() => {
    let active = true;
    let unlisten = () => {};

    void listenToTauriTrayActions(handlers)
      .then((nextUnlisten) => {
        if (!active) {
          nextUnlisten();
          return;
        }
        unlisten = nextUnlisten;
      })
      .catch((error: unknown) => {
        if (active) console.warn("Failed to bind Tauri tray actions.", error);
      });

    return () => {
      active = false;
      unlisten();
    };
  }, [handlers]);
};
