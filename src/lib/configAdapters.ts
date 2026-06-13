import { parse, stringify } from "smol-toml";
import type { ClientApplyPlan, ConfigWriteOperation } from "./models";

export interface FileSystemAdapter {
  readText(path: string): string | null | Promise<string | null>;
  writeText(path: string, contents: string): void | Promise<void>;
}

export type SecretResolver = (secretRef: string) => string | Promise<string>;

export interface ClientConfigApplyInput {
  plan: ClientApplyPlan;
  resolveSecret?: SecretResolver;
}

export interface AppliedConfigOperation {
  type: ConfigWriteOperation["type"];
  path: string;
}

export interface ClientConfigApplyResult {
  client: ClientApplyPlan["client"];
  tokenId: string;
  configPath: string;
  backupPath: string;
  protectedPaths: string[];
  restartRequired: boolean;
  changedPaths: string[];
  operations: AppliedConfigOperation[];
  notes: string[];
}

type ApplySource = ClientApplyPlan | ClientConfigApplyInput;
type JsonObject = Record<string, unknown>;

const toInput = (source: ApplySource): ClientConfigApplyInput =>
  "operations" in source ? { plan: source } : source;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const deepMerge = (base: JsonObject, patch: JsonObject): JsonObject => {
  const next: JsonObject = { ...base };

  for (const [key, value] of Object.entries(patch)) {
    if (isObject(value) && isObject(next[key])) {
      next[key] = deepMerge(next[key] as JsonObject, value);
    } else if (isObject(value)) {
      next[key] = deepMerge({}, value);
    } else {
      next[key] = value;
    }
  }

  return next;
};

const readTextOrEmpty = async (fs: FileSystemAdapter, path: string): Promise<string> =>
  (await fs.readText(path)) ?? "";

const resolveSecretValue = async (
  secretRef: string,
  resolveSecret: SecretResolver | undefined,
): Promise<string> => {
  if (resolveSecret) return resolveSecret(secretRef);
  if (secretRef.startsWith("secure:")) {
    throw new Error(`Secret resolver is required for ${secretRef}.`);
  }
  return secretRef;
};

const backupFile = async (
  fs: FileSystemAdapter,
  operation: Extract<ConfigWriteOperation, { type: "backup" }>,
) => {
  const contents = await readTextOrEmpty(fs, operation.sourcePath);
  await fs.writeText(operation.backupPath, contents);
};

const parseJsonObject = (contents: string, path: string): JsonObject => {
  if (contents.trim() === "") return {};
  const parsed = JSON.parse(contents) as unknown;
  if (!isObject(parsed)) {
    throw new Error(`Expected JSON object in ${path}.`);
  }
  return parsed;
};

const mergeClaudeSettings = async (
  fs: FileSystemAdapter,
  operation: Extract<ConfigWriteOperation, { type: "merge-json" }>,
  resolveSecret?: SecretResolver,
) => {
  const existing = parseJsonObject(await readTextOrEmpty(fs, operation.targetPath), operation.targetPath);
  const patchEnv = isObject(operation.patch.env) ? operation.patch.env : {};
  const envPatch: JsonObject = {};

  if (typeof patchEnv.ANTHROPIC_BASE_URL === "string") {
    envPatch.ANTHROPIC_BASE_URL = patchEnv.ANTHROPIC_BASE_URL;
  }
  if (typeof patchEnv.ANTHROPIC_AUTH_TOKEN === "string") {
    envPatch.ANTHROPIC_AUTH_TOKEN = await resolveSecretValue(
      patchEnv.ANTHROPIC_AUTH_TOKEN,
      resolveSecret,
    );
  }

  const merged = deepMerge(existing, { env: envPatch });
  await fs.writeText(operation.targetPath, `${JSON.stringify(merged, null, 2)}\n`);
};

const mergeToml = async (
  fs: FileSystemAdapter,
  operation: Extract<ConfigWriteOperation, { type: "merge-toml" }>,
) => {
  const contents = await readTextOrEmpty(fs, operation.targetPath);
  const existing = contents.trim() === "" ? {} : (parse(contents) as JsonObject);
  const merged = deepMerge(existing, operation.patch);
  await fs.writeText(operation.targetPath, stringify(merged));
};

const quoteEnvValue = (value: string) =>
  JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

const writeSecretFile = async (
  fs: FileSystemAdapter,
  operation: Extract<ConfigWriteOperation, { type: "write-tool-secret" }>,
  resolveSecret?: SecretResolver,
) => {
  const secret = await resolveSecretValue(operation.secretRef, resolveSecret);
  await fs.writeText(operation.targetPath, `${operation.key}=${quoteEnvValue(secret)}\n`);
};

const assertCodexProtectedPaths = (plan: ClientApplyPlan) => {
  const protectedPaths = new Set(plan.protectedPaths);
  for (const operation of plan.operations) {
    const writePath =
      operation.type === "backup"
        ? operation.backupPath
        : operation.type === "write-tool-secret"
          ? operation.targetPath
          : operation.targetPath;

    if (protectedPaths.has(writePath)) {
      throw new Error(`Refusing to write protected Codex path: ${writePath}`);
    }
  }
};

const applyPlan = async (
  expectedClient: ClientApplyPlan["client"],
  source: ApplySource,
  fs: FileSystemAdapter,
): Promise<ClientConfigApplyResult> => {
  const { plan, resolveSecret } = toInput(source);
  if (plan.client !== expectedClient) {
    throw new Error(`Expected ${expectedClient} apply plan, received ${plan.client}.`);
  }
  if (expectedClient === "codex") {
    assertCodexProtectedPaths(plan);
  }

  const changedPaths: string[] = [];
  const operations: AppliedConfigOperation[] = [];

  for (const operation of plan.operations) {
    if (operation.type === "backup") {
      await backupFile(fs, operation);
      changedPaths.push(operation.backupPath);
      operations.push({ type: operation.type, path: operation.backupPath });
    } else if (operation.type === "merge-json") {
      await mergeClaudeSettings(fs, operation, resolveSecret);
      changedPaths.push(operation.targetPath);
      operations.push({ type: operation.type, path: operation.targetPath });
    } else if (operation.type === "merge-toml") {
      await mergeToml(fs, operation);
      changedPaths.push(operation.targetPath);
      operations.push({ type: operation.type, path: operation.targetPath });
    } else {
      await writeSecretFile(fs, operation, resolveSecret);
      changedPaths.push(operation.targetPath);
      operations.push({ type: operation.type, path: operation.targetPath });
    }
  }

  return {
    client: plan.client,
    tokenId: plan.tokenId,
    configPath: plan.configPath,
    backupPath: plan.backupPath,
    protectedPaths: [...plan.protectedPaths],
    restartRequired: plan.restartRequired,
    changedPaths,
    operations,
    notes: [...plan.notes],
  };
};

export const applyClaudeConfig = (source: ApplySource, fs: FileSystemAdapter) =>
  applyPlan("claude", source, fs);

export const applyCodexConfig = (source: ApplySource, fs: FileSystemAdapter) =>
  applyPlan("codex", source, fs);
