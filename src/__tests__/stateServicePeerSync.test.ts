import { describe, expect, it } from "vitest";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import { resolveHomeConfigPaths } from "../lib/platformPaths";
import { DeployToolStateService } from "../lib/stateService";

const paths = resolveHomeConfigPaths({
  platform: "win32",
  homeDir: "%USERPROFILE%",
  now: new Date("2026-06-04T10:20:30.000Z"),
});

describe("DeployToolStateService peer state replacement", () => {
  it("replaces tray-local state from a main-window snapshot without sharing mutable references", () => {
    const service = new DeployToolStateService({ paths });
    const peerState = createMockDeployNewApiState();
    peerState.keys[0].name = "main-window-key";
    const emissions: string[] = [];
    service.subscribe((state) => {
      emissions.push(state.keys[0].name);
    });

    const after = service.replaceStateFromPeer(peerState);
    peerState.keys[0].name = "mutated-after-publish";

    expect(after.keys[0].name).toBe("main-window-key");
    expect(service.getSnapshot().keys[0].name).toBe("main-window-key");
    expect(emissions).toEqual(["main-window-key"]);
  });
});
