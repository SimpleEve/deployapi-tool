import { describe, expect, it } from "vitest";
import { resolveHomeConfigPaths } from "../lib/platformPaths";

const now = new Date("2026-06-04T10:20:30.000Z");

describe("resolveHomeConfigPaths", () => {
  it("resolves Windows home-based Claude and Codex config paths", () => {
    const paths = resolveHomeConfigPaths({
      platform: "win32",
      homeDir: "C:\\Users\\Ada",
      now,
    });

    expect(paths.claude.configPath).toBe("C:\\Users\\Ada\\.claude\\settings.json");
    expect(paths.codex.configPath).toBe("C:\\Users\\Ada\\.codex\\config.toml");
    expect(paths.codex.authCachePath).toBe("C:\\Users\\Ada\\.codex\\auth.json");
    expect(paths.codex.providerSecretPath).toBe(
      "C:\\Users\\Ada\\.deploy-newapi-tool\\codex\\deploy-api.env",
    );
    expect(paths.claude.backupPath).toContain(
      "C:\\Users\\Ada\\.deploy-newapi-tool\\backups\\claude\\settings.2026-06-04T10-20-30-000Z.json",
    );
  });

  it("resolves macOS home-based paths without Windows separators", () => {
    const paths = resolveHomeConfigPaths({
      platform: "darwin",
      homeDir: "/Users/ada",
      now,
    });

    expect(paths.claude.configPath).toBe("/Users/ada/.claude/settings.json");
    expect(paths.codex.configPath).toBe("/Users/ada/.codex/config.toml");
    expect(paths.codex.authCachePath).toBe("/Users/ada/.codex/auth.json");
    expect(paths.claude.backupPath).toBe(
      "/Users/ada/.deploy-newapi-tool/backups/claude/settings.2026-06-04T10-20-30-000Z.json",
    );
  });

  it("resolves Linux home-based paths", () => {
    const paths = resolveHomeConfigPaths({
      platform: "linux",
      homeDir: "/home/ada",
      now,
    });

    expect(paths.claude.configPath).toBe("/home/ada/.claude/settings.json");
    expect(paths.codex.configPath).toBe("/home/ada/.codex/config.toml");
    expect(paths.codex.providerSecretPath).toBe(
      "/home/ada/.deploy-newapi-tool/codex/deploy-api.env",
    );
  });
});
