import { describe, expect, it, vi } from "vitest";
import { handleTrayAction, isTrayAction, type TrayActionHandlers } from "../lib/tauriTrayBridge";

const createHandlers = () => ({
  openPanel: vi.fn(),
  refresh: vi.fn(),
  testWatched: vi.fn(),
  togglePause: vi.fn(),
}) satisfies TrayActionHandlers;

describe("tauri tray bridge", () => {
  it("maps tray actions to mock app handlers", () => {
    const handlers = createHandlers();

    expect(handleTrayAction("open_panel", handlers)).toBe(true);
    expect(handleTrayAction("refresh", handlers)).toBe(true);
    expect(handleTrayAction("test_watched", handlers)).toBe(true);
    expect(handleTrayAction("pause_resume", handlers)).toBe(true);

    expect(handlers.openPanel).toHaveBeenCalledTimes(1);
    expect(handlers.refresh).toHaveBeenCalledTimes(1);
    expect(handlers.testWatched).toHaveBeenCalledTimes(1);
    expect(handlers.togglePause).toHaveBeenCalledTimes(1);
  });

  it("ignores unknown or malformed payloads", () => {
    const handlers = createHandlers();

    expect(handleTrayAction("quit", handlers)).toBe(false);
    expect(handleTrayAction({ action: "refresh" }, handlers)).toBe(false);

    expect(handlers.openPanel).not.toHaveBeenCalled();
    expect(handlers.refresh).not.toHaveBeenCalled();
    expect(handlers.testWatched).not.toHaveBeenCalled();
    expect(handlers.togglePause).not.toHaveBeenCalled();
  });

  it("recognizes only supported native tray action names", () => {
    expect(isTrayAction("open_panel")).toBe(true);
    expect(isTrayAction("refresh")).toBe(true);
    expect(isTrayAction("test_watched")).toBe(true);
    expect(isTrayAction("pause_resume")).toBe(true);
    expect(isTrayAction("open-panel")).toBe(false);
  });
});
