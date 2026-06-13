import type {
  ClientApplyPlan,
  ClientKind,
  DeployToolState,
  KeySnapshot,
} from "./models";
import type { PlatformConfigPaths } from "./platformPaths";

export interface ClientApplyPlanInput {
  client: ClientKind;
  key: KeySnapshot;
  state: DeployToolState;
  paths: PlatformConfigPaths;
}

const DEPLOY_API_PROVIDER = "deploy-api";
const DEPLOY_API_KEY_ENV = "DEPLOY_API_API_KEY";

const baseUrlWithVersion = (baseUrl: string) =>
  baseUrl.replace(/\/+$/, "").endsWith("/v1")
    ? baseUrl.replace(/\/+$/, "")
    : `${baseUrl.replace(/\/+$/, "")}/v1`;

export const buildClientApplyPlan = ({
  client,
  key,
  state,
  paths,
}: ClientApplyPlanInput): ClientApplyPlan => {
  if (client === "claude") {
    return {
      client,
      tokenId: key.id,
      configPath: paths.claude.configPath,
      backupPath: paths.claude.backupPath,
      protectedPaths: [],
      restartRequired: false,
      operations: [
        {
          type: "backup",
          sourcePath: paths.claude.configPath,
          backupPath: paths.claude.backupPath,
        },
        {
          type: "merge-json",
          targetPath: paths.claude.configPath,
          preserveUnknownFields: true,
          patch: {
            env: {
              ANTHROPIC_BASE_URL: state.server.baseUrl.replace(/\/+$/, ""),
              ANTHROPIC_AUTH_TOKEN: key.secretRef,
            },
          },
        },
      ],
      notes: [
        "Create a timestamped backup before writing Claude Code settings.",
        "Only update deploy-api env fields and preserve unrelated settings.",
      ],
    };
  }

  return {
    client,
    tokenId: key.id,
    configPath: paths.codex.configPath,
    backupPath: paths.codex.backupPath,
    protectedPaths: [paths.codex.authCachePath],
    restartRequired: true,
    operations: [
      {
        type: "backup",
        sourcePath: paths.codex.configPath,
        backupPath: paths.codex.backupPath,
      },
      {
        type: "write-tool-secret",
        targetPath: paths.codex.providerSecretPath,
        key: DEPLOY_API_KEY_ENV,
        secretRef: key.secretRef,
      },
      {
        type: "merge-toml",
        targetPath: paths.codex.configPath,
        providerName: DEPLOY_API_PROVIDER,
        preserveUnknownFields: true,
        patch: {
          model_providers: {
            [DEPLOY_API_PROVIDER]: {
              name: DEPLOY_API_PROVIDER,
              base_url: baseUrlWithVersion(state.server.baseUrl),
              api_key_env_var: DEPLOY_API_KEY_ENV,
            },
          },
          profiles: {
            [DEPLOY_API_PROVIDER]: {
              model_provider: DEPLOY_API_PROVIDER,
            },
          },
        },
      },
    ],
    notes: [
      "Write a dedicated deploy-api provider instead of replacing Codex auth cache.",
      "Preserve unrelated Codex configuration such as MCP, sandbox, approvals, profiles, and skills.",
      "Codex may need restart to reload provider configuration.",
    ],
  };
};
