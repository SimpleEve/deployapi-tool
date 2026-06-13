import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { applyClaudeConfig, applyCodexConfig, type FileSystemAdapter } from "../lib/configAdapters";
import { buildClientApplyPlan } from "../lib/clientPlans";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type { ClientKind, KeySnapshot } from "../lib/models";
import { resolveHomeConfigPaths, type PlatformConfigPaths, type SupportedPlatform } from "../lib/platformPaths";

class MemoryFileSystem implements FileSystemAdapter {
  readonly files = new Map<string, string>();
  readonly reads: string[] = [];
  readonly writes: Array<{ path: string; contents: string }> = [];

  constructor(initialFiles: Record<string, string> = {}) {
    for (const [path, contents] of Object.entries(initialFiles)) {
      this.files.set(path, contents);
    }
  }

  readText(path: string): string | null {
    this.reads.push(path);
    return this.files.get(path) ?? null;
  }

  writeText(path: string, contents: string): void {
    this.writes.push({ path, contents });
    this.files.set(path, contents);
  }

  get(path: string): string {
    const contents = this.files.get(path);
    if (contents === undefined) {
      throw new Error(`Missing file: ${path}`);
    }
    return contents;
  }
}

const now = new Date("2026-06-04T10:20:30.000Z");

const createPaths = (platform: SupportedPlatform, homeDir: string) =>
  resolveHomeConfigPaths({ platform, homeDir, now });

const findKey = (id: string): KeySnapshot => {
  const key = createMockDeployNewApiState().keys.find((item) => item.id === id);
  if (!key) throw new Error(`Missing mock key ${id}`);
  return key;
};

const createPlan = (client: ClientKind, paths: PlatformConfigPaths) =>
  buildClientApplyPlan({
    client,
    key: findKey(client === "claude" ? "key_claude_prod_main" : "key_codex_fast_01"),
    state: createMockDeployNewApiState(),
    paths,
  });

describe("config adapters", () => {
  it("merges only Claude env fields while preserving unknown settings", async () => {
    const paths = createPaths("linux", "/home/ada");
    const originalSettings = {
      env: {
        EXISTING_FLAG: "keep-me",
        ANTHROPIC_BASE_URL: "https://old.example.com",
      },
      mcpServers: {
        deploy: { command: "node", args: ["server.js"] },
      },
      permissions: { allow: ["Bash(npm test)"] },
      model: "claude-sonnet-4-20250514",
    };
    const fs = new MemoryFileSystem({
      [paths.claude.configPath]: `${JSON.stringify(originalSettings, null, 2)}\n`,
    });

    const result = await applyClaudeConfig(
      {
        plan: createPlan("claude", paths),
        resolveSecret: () => "sk-claude-secret",
      },
      fs,
    );

    const merged = JSON.parse(fs.get(paths.claude.configPath)) as typeof originalSettings;
    expect(merged.env).toEqual({
      EXISTING_FLAG: "keep-me",
      ANTHROPIC_BASE_URL: "https://direct.deploy-api.com",
      ANTHROPIC_AUTH_TOKEN: "sk-claude-secret",
    });
    expect(merged.mcpServers).toEqual(originalSettings.mcpServers);
    expect(merged.permissions).toEqual(originalSettings.permissions);
    expect(merged.model).toBe(originalSettings.model);
    expect(fs.get(paths.claude.backupPath)).toBe(`${JSON.stringify(originalSettings, null, 2)}\n`);
    expect(JSON.stringify(result)).not.toContain("sk-claude-secret");
  });

  it("creates Claude settings and backup when the file does not exist", async () => {
    const paths = createPaths("darwin", "/Users/ada");
    const fs = new MemoryFileSystem();

    await applyClaudeConfig(
      {
        plan: createPlan("claude", paths),
        resolveSecret: () => "sk-created-secret",
      },
      fs,
    );

    const merged = JSON.parse(fs.get(paths.claude.configPath)) as {
      env: Record<string, string>;
    };
    expect(fs.get(paths.claude.backupPath)).toBe("");
    expect(merged.env.ANTHROPIC_BASE_URL).toBe("https://direct.deploy-api.com");
    expect(merged.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-created-secret");
  });

  it("merges Codex provider and profile while preserving unrelated TOML fields", async () => {
    const paths = createPaths("linux", "/home/ada");
    const existingToml = [
      'approval_policy = "on-request"',
      'sandbox_mode = "workspace-write"',
      "",
      "[profiles.default]",
      'model_provider = "openai"',
      'model = "gpt-4.1"',
      "",
      "[model_providers.openai]",
      'base_url = "https://api.openai.com/v1"',
      "",
      "[mcp_servers.local]",
      'command = "node"',
      'args = ["server.js"]',
      "",
    ].join("\n");
    const fs = new MemoryFileSystem({
      [paths.codex.configPath]: existingToml,
      [paths.codex.authCachePath]: '{"tokens":["must-not-touch"]}\n',
    });

    const result = await applyCodexConfig(
      {
        plan: createPlan("codex", paths),
        resolveSecret: () => "sk-codex-secret",
      },
      fs,
    );

    const merged = parse(fs.get(paths.codex.configPath)) as Record<string, any>;
    expect(merged.approval_policy).toBe("on-request");
    expect(merged.sandbox_mode).toBe("workspace-write");
    expect(merged.profiles.default.model_provider).toBe("openai");
    expect(merged.model_providers.openai.base_url).toBe("https://api.openai.com/v1");
    expect(merged.mcp_servers.local.command).toBe("node");
    expect(merged.model_providers["deploy-api"]).toEqual({
      name: "deploy-api",
      base_url: "https://direct.deploy-api.com/v1",
      api_key_env_var: "DEPLOY_API_API_KEY",
    });
    expect(merged.profiles["deploy-api"]).toEqual({
      model_provider: "deploy-api",
    });
    expect(fs.get(paths.codex.backupPath)).toBe(existingToml);
    expect(fs.get(paths.codex.providerSecretPath)).toBe('DEPLOY_API_API_KEY="sk-codex-secret"\n');
    expect(JSON.stringify(result)).not.toContain("sk-codex-secret");
  });

  it("does not read or write Codex auth.json", async () => {
    const paths = createPaths("win32", "C:\\Users\\Ada");
    const fs = new MemoryFileSystem({
      [paths.codex.authCachePath]: '{"cached":true}\n',
    });

    await applyCodexConfig(
      {
        plan: createPlan("codex", paths),
        resolveSecret: () => "sk-auth-protection-secret",
      },
      fs,
    );

    expect(fs.reads).not.toContain(paths.codex.authCachePath);
    expect(fs.writes.map((write) => write.path)).not.toContain(paths.codex.authCachePath);
    expect(fs.get(paths.codex.authCachePath)).toBe('{"cached":true}\n');
  });

  it("refuses a Codex plan that targets a protected path", async () => {
    const paths = createPaths("linux", "/home/ada");
    const plan = createPlan("codex", paths);
    const unsafePlan = {
      ...plan,
      operations: [
        ...plan.operations,
        {
          type: "write-tool-secret" as const,
          targetPath: paths.codex.authCachePath,
          key: "DEPLOY_API_API_KEY",
          secretRef: "secure:key/codex-fast-01",
        },
      ],
    };

    await expect(applyCodexConfig({ plan: unsafePlan }, new MemoryFileSystem())).rejects.toThrow(
      /protected Codex path/,
    );
  });

  it("requires a resolver before writing secure secret references", async () => {
    const paths = createPaths("linux", "/home/ada");

    await expect(applyClaudeConfig(createPlan("claude", paths), new MemoryFileSystem())).rejects.toThrow(
      /Secret resolver is required/,
    );
    await expect(applyCodexConfig(createPlan("codex", paths), new MemoryFileSystem())).rejects.toThrow(
      /Secret resolver is required/,
    );
  });

  // Codex apply plans deliberately leave model selection to Codex itself.
  it("does not set a default model in the generated Codex deploy-api profile", () => {
    const paths = createPaths("linux", "/home/ada");
    const state = createMockDeployNewApiState();
    state.clients.codex.model = "client-model";
    const key: KeySnapshot = { ...findKey("key_codex_fast_01"), modelLimits: ["k-model"] };
    const plan = buildClientApplyPlan({ client: "codex", key, state, paths });
    const merge = plan.operations.find((operation) => operation.type === "merge-toml") as unknown as {
      patch: { profiles: Record<string, Record<string, string>> };
    };

    expect(merge.patch.profiles["deploy-api"]).toEqual({ model_provider: "deploy-api" });
    expect(merge.patch.profiles["deploy-api"]).not.toHaveProperty("model");
  });

  it("uses only paths supplied by the platform path abstraction and apply plan", async () => {
    const cases: Array<[SupportedPlatform, string]> = [
      ["win32", "C:\\Users\\Ada"],
      ["darwin", "/Users/ada"],
      ["linux", "/home/ada"],
    ];

    for (const [platform, homeDir] of cases) {
      const paths = createPaths(platform, homeDir);
      const plan = createPlan("codex", paths);
      const fs = new MemoryFileSystem();

      const result = await applyCodexConfig(
        {
          plan,
          resolveSecret: () => "sk-platform-secret",
        },
        fs,
      );

      expect(result.configPath).toBe(paths.codex.configPath);
      expect(result.backupPath).toBe(paths.codex.backupPath);
      expect(fs.writes.map((write) => write.path)).toEqual([
        plan.backupPath,
        paths.codex.providerSecretPath,
        plan.configPath,
      ]);
    }
  });
});
