import type { ClientKind } from "./models";

export type SupportedPlatform = "win32" | "darwin" | "linux";

export interface PlatformPathInput {
  platform: SupportedPlatform;
  homeDir: string;
  now?: Date;
}

export interface ClientConfigPaths {
  client: ClientKind;
  configPath: string;
  backupDir: string;
  backupPath: string;
}

export interface PlatformConfigPaths {
  homeDir: string;
  platform: SupportedPlatform;
  claude: ClientConfigPaths;
  codex: ClientConfigPaths & {
    authCachePath: string;
    providerSecretPath: string;
  };
}

const timestampForPath = (now: Date) =>
  now.toISOString().replace(/[:.]/g, "-");

const trimSeparators = (value: string) => value.replace(/[\\/]+$/g, "");

const pathApiFor = (platform: SupportedPlatform) => {
  const separator = platform === "win32" ? "\\" : "/";

  return {
    join: (...parts: string[]) => {
      const [first = "", ...rest] = parts;
      return [
        trimSeparators(first),
        ...rest.map((part) => part.replace(/^[\\/]+|[\\/]+$/g, "")),
      ]
        .filter(Boolean)
        .join(separator);
    },
  };
};

export const resolveHomeConfigPaths = ({
  platform,
  homeDir,
  now = new Date(),
}: PlatformPathInput): PlatformConfigPaths => {
  const p = pathApiFor(platform);
  const stamp = timestampForPath(now);

  const claudeDir = p.join(homeDir, ".claude");
  const codexDir = p.join(homeDir, ".codex");
  const toolDir = p.join(homeDir, ".deploy-newapi-tool");

  const claudeConfig = p.join(claudeDir, "settings.json");
  const codexConfig = p.join(codexDir, "config.toml");

  return {
    homeDir,
    platform,
    claude: {
      client: "claude",
      configPath: claudeConfig,
      backupDir: p.join(toolDir, "backups", "claude"),
      backupPath: p.join(toolDir, "backups", "claude", `settings.${stamp}.json`),
    },
    codex: {
      client: "codex",
      configPath: codexConfig,
      backupDir: p.join(toolDir, "backups", "codex"),
      backupPath: p.join(toolDir, "backups", "codex", `config.${stamp}.toml`),
      authCachePath: p.join(codexDir, "auth.json"),
      providerSecretPath: p.join(toolDir, "codex", "deploy-api.env"),
    },
  };
};
