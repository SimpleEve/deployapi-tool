/**
 * credential-store 的 TS 侧薄桥（spec §1.2 / §3）。
 *
 * 职责：
 * - secretRef 编解码：canonical `secure:<namespace>/<id>`，受控 namespace（deploy-newapi / key），
 *   非 canonical → invalid_ref 且**不触达底层**（spec §3.3.1 / §3.4）。
 * - **非 `secure:` 前缀字符串不过本模块、直当明文**——保 `configAdapters.ts` 既有直通语义、不破坏既有测试
 *   （spec §3.4 / §4.3）。
 * - 把五原语 invoke 到 Rust command（明文仅瞬时过桥）；底层错误归一为统一 kind（spec §3.2）。
 * - 全量脱敏 bearer / sk / authorization——复用 `redactSecret` 口径（spec §3.3.10 / §4.2）。
 * - `resolve` 直接充当 `configAdapters.ts` 的 `SecretResolver = (secretRef) => string | Promise<string>`，无适配层。
 * - 底层后端可注入（默认 Tauri invoke，测试注入内存桥），单测不触真实 OS keychain / 不触真实 invoke
 *   （spec §4.1 / §5.1）。
 *
 * 安全纪律：明文只存在于 store 入参、resolve 返回值、桥的瞬时传输三处；不进普通状态 / 日志 / 错误。
 * 存储不可用一律 `unavailable` 失败，**绝不**落明文兜底（spec §3.4 降级口径）。
 */

import type { SecretResolver } from "./configAdapters";
import { redactSecret } from "./deployNewApiClient";

// ---------------------------------------------------------------------------
// secretRef 编解码 + 受控 namespace（spec §3.3.1 / §3.4，对齐 mockDeployNewApi.ts 既有取值）
// ---------------------------------------------------------------------------

/** secretRef 的统一前缀；也是「这是受保护引用、必须经本模块解析」的判别标志。 */
export const SECURE_PREFIX = "secure:";

/** 受控 namespace 枚举（MVP）。新增须经 change 显式扩充。 */
export const SECRET_NAMESPACES = ["deploy-newapi", "key"] as const;
export type SecretNamespace = (typeof SECRET_NAMESPACES)[number];

const isControlledNamespace = (value: string): value is SecretNamespace =>
  (SECRET_NAMESPACES as readonly string[]).includes(value);

/** 是否带 `secure:` 前缀——决定该字符串是否归本模块接管（spec §3.4 非 secure 直通）。 */
export const isSecureRef = (value: string): boolean => value.startsWith(SECURE_PREFIX);

/** 把 (namespace,id) 编码为 canonical secretRef。id 须为单段非空、不含 `/`。 */
export const encodeSecretRef = (namespace: SecretNamespace, id: string): string => {
  if (!isControlledNamespace(namespace)) {
    throw new CredentialStoreError("invalid_ref", `Namespace "${namespace}" is not in the controlled set.`);
  }
  if (id.length === 0 || id.includes("/")) {
    throw new CredentialStoreError("invalid_ref", "Secret id must be a single non-empty segment.");
  }
  return `${SECURE_PREFIX}${namespace}/${id}`;
};

export interface SecretRefParts {
  namespace: SecretNamespace;
  id: string;
}

/**
 * 解码 secretRef → (namespace,id)。非 canonical（缺前缀 / 结构不合法 / namespace 越界 /
 * 重编码不回原串）一律抛 `invalid_ref`，调用方据此不触达底层。
 */
export const decodeSecretRef = (secretRef: string): SecretRefParts => {
  if (!isSecureRef(secretRef)) {
    throw new CredentialStoreError("invalid_ref", "secretRef must start with the secure: prefix.");
  }
  const rest = secretRef.slice(SECURE_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) {
    throw new CredentialStoreError("invalid_ref", "secretRef must be secure:<namespace>/<id>.");
  }
  const namespace = rest.slice(0, slash);
  const id = rest.slice(slash + 1);
  if (id.includes("/")) {
    throw new CredentialStoreError("invalid_ref", "secretRef id must be a single segment.");
  }
  if (!isControlledNamespace(namespace)) {
    throw new CredentialStoreError("invalid_ref", `secretRef namespace "${namespace}" is not in the controlled set.`);
  }
  // 重编码须回到原串（canonical 自反校验）。
  if (`${SECURE_PREFIX}${namespace}/${id}` !== secretRef) {
    throw new CredentialStoreError("invalid_ref", "secretRef is not canonical.");
  }
  return { namespace, id };
};

// ---------------------------------------------------------------------------
// 错误 kind 矩阵（spec §3.2）
// ---------------------------------------------------------------------------

export type SecretErrorKind = "unavailable" | "not_found" | "invalid_ref" | "denied" | "unknown";

/** `unavailable` 的结构化细分（spec §3.2 / G6）。 */
export type UnavailableReason = "locked" | "platform";

const ERROR_KINDS: readonly SecretErrorKind[] = [
  "unavailable",
  "not_found",
  "invalid_ref",
  "denied",
  "unknown",
];

const isErrorKind = (value: unknown): value is SecretErrorKind =>
  typeof value === "string" && (ERROR_KINDS as readonly string[]).includes(value);

/**
 * 统一凭据存储错误。`message` 恒已脱敏；`unavailable` 时可带 `reason`/`recoverable` 细分。
 * 明文绝不进入本错误的任何字段。
 */
export class CredentialStoreError extends Error {
  readonly kind: SecretErrorKind;
  readonly reason?: UnavailableReason;
  readonly recoverable?: boolean;

  constructor(
    kind: SecretErrorKind,
    message: string,
    options: { reason?: UnavailableReason; recoverable?: boolean } = {},
  ) {
    super(redactSecret(message));
    this.name = "CredentialStoreError";
    this.kind = kind;
    this.reason = options.reason;
    this.recoverable = options.recoverable;
  }
}

/** Rust command 失败时跨桥回来的形态（spec §3.2 / §4.3 双端一致契约）。 */
export interface SecretErrorPayload {
  kind: string;
  message?: string;
  reason?: string;
  recoverable?: boolean;
}

const asUnavailableReason = (value: unknown): UnavailableReason | undefined =>
  value === "locked" || value === "platform" ? value : undefined;

/**
 * 把任意底层失败（桥拒绝 payload / 已是 CredentialStoreError / 杂项）归一为 CredentialStoreError。
 * 未识别的一律 `unknown`，并对消息全量脱敏。
 */
export const normalizeSecretError = (error: unknown): CredentialStoreError => {
  if (error instanceof CredentialStoreError) return error;

  // Rust command reject 的结构化 payload。
  if (error && typeof error === "object" && "kind" in error) {
    const payload = error as SecretErrorPayload;
    const kind: SecretErrorKind = isErrorKind(payload.kind) ? payload.kind : "unknown";
    const message = typeof payload.message === "string" ? payload.message : `Secret store error (${kind}).`;
    return new CredentialStoreError(kind, message, {
      reason: asUnavailableReason(payload.reason),
      recoverable: typeof payload.recoverable === "boolean" ? payload.recoverable : undefined,
    });
  }

  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Secret store error.";
  return new CredentialStoreError("unknown", message);
};

// ---------------------------------------------------------------------------
// 可注入底层后端（spec §4.1）：默认 Tauri invoke，测试注入内存桥。
// ---------------------------------------------------------------------------

/** probeAvailability 结论（spec §3.2 / §3.3.7）。不含任何凭据内容。 */
export interface ProbeResult {
  available: boolean;
  platform: string;
  reason?: UnavailableReason;
  recoverable?: boolean;
  message?: string;
}

/**
 * 底层后端契约：与 Rust 五 command 一一对应。失败以 reject（payload 或 CredentialStoreError）表达。
 * 入参 (namespace,id,plaintext) / secretRef 已由上层 codec 校验（passthrough/invalid_ref 不会到这）。
 */
export interface CredentialStoreBackend {
  store(input: { namespace: SecretNamespace; id: string; plaintext: string }): Promise<string>;
  resolve(input: { secretRef: string }): Promise<string>;
  remove(input: { secretRef: string }): Promise<void>;
  exists(input: { secretRef: string }): Promise<boolean>;
  probe(): Promise<ProbeResult>;
}

/** Tauri command 名（与 main.rs 注册一致）。 */
const COMMAND = {
  store: "secret_store_store",
  resolve: "secret_store_resolve",
  remove: "secret_store_remove",
  exists: "secret_store_exists",
  probe: "secret_store_probe",
} as const;

/**
 * 默认后端：经 `@tauri-apps/api/core` 的 invoke 调 Rust command。明文仅作 invoke 参数瞬时过桥。
 * 注意：参数名须与 Rust command 签名一致（snake_case → Tauri 自动从 camelCase 映射；
 * 此处直接用 secretRef，Tauri 2 会映射到 Rust 的 `secret_ref`）。
 */
export const createTauriBackend = (): CredentialStoreBackend => {
  const call = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<T>(command, args);
  };

  return {
    store: ({ namespace, id, plaintext }) => call<string>(COMMAND.store, { namespace, id, plaintext }),
    resolve: ({ secretRef }) => call<string>(COMMAND.resolve, { secretRef }),
    remove: ({ secretRef }) => call<void>(COMMAND.remove, { secretRef }),
    exists: ({ secretRef }) => call<boolean>(COMMAND.exists, { secretRef }),
    probe: () => call<ProbeResult>(COMMAND.probe),
  };
};

// ---------------------------------------------------------------------------
// 五原语客户端（spec §3.3.3–§3.3.7）。
// ---------------------------------------------------------------------------

export interface CredentialStore {
  /** 写入/更新明文 → 回传 canonical secretRef。同 (namespace,id) 覆盖。 */
  store(namespace: SecretNamespace, id: string, plaintext: string): Promise<string>;
  /**
   * 解析 secretRef → 运行时明文。**非 `secure:` 前缀字符串直通**（直当明文，不过本模块）。
   * 签名兼容 `configAdapters.ts` 的 `SecretResolver`，可无适配层传入。
   */
  resolve: SecretResolver;
  /** 删除底层条目；幂等成功。 */
  remove(secretRef: string): Promise<void>;
  /** secretRef 是否仍可解析为明文；不回传明文。 */
  exists(secretRef: string): Promise<boolean>;
  /** 健康自检：当前平台 OS 安全存储是否可用。 */
  probe(): Promise<ProbeResult>;
}

/**
 * 用一个（可注入的）后端构造 credential-store 客户端。
 * 默认后端经 Tauri invoke；测试注入内存桥（不触真实 OS keychain / 不触真实 invoke）。
 */
export const createCredentialStore = (
  backend: CredentialStoreBackend = createTauriBackend(),
): CredentialStore => {
  const store = async (namespace: SecretNamespace, id: string, plaintext: string): Promise<string> => {
    // 先在 TS 侧校验形态（受控 namespace、单段 id）；非法即 invalid_ref，不触底层。
    const expectedRef = encodeSecretRef(namespace, id);
    try {
      const returnedRef = await backend.store({ namespace, id, plaintext });
      return returnedRef || expectedRef;
    } catch (error) {
      throw normalizeSecretError(error);
    }
  };

  const resolve: SecretResolver = async (secretRef: string): Promise<string> => {
    // 非 secure: 前缀：沿用 configAdapters.ts 既有约定，直当明文、不过本模块（保既有测试）。
    if (!isSecureRef(secretRef)) {
      return secretRef;
    }
    // canonical 校验失败 → invalid_ref，不触底层（decodeSecretRef 抛 CredentialStoreError）。
    decodeSecretRef(secretRef);
    try {
      return await backend.resolve({ secretRef });
    } catch (error) {
      throw normalizeSecretError(error);
    }
  };

  const remove = async (secretRef: string): Promise<void> => {
    decodeSecretRef(secretRef);
    try {
      await backend.remove({ secretRef });
    } catch (error) {
      throw normalizeSecretError(error);
    }
  };

  const exists = async (secretRef: string): Promise<boolean> => {
    decodeSecretRef(secretRef);
    try {
      return await backend.exists({ secretRef });
    } catch (error) {
      throw normalizeSecretError(error);
    }
  };

  const probe = async (): Promise<ProbeResult> => {
    try {
      return await backend.probe();
    } catch (error) {
      throw normalizeSecretError(error);
    }
  };

  return { store, resolve, remove, exists, probe };
};

/**
 * 默认单例（生产用，经 Tauri invoke）。其 `resolve` 可直接充当 `configAdapters.ts` 的 `SecretResolver`：
 *
 *     await applyClaudeConfig({ plan, resolveSecret: credentialStore.resolve }, fs);
 */
export const credentialStore: CredentialStore = createCredentialStore();

/** 可直接作为 `SecretResolver` 传入 configAdapters（无适配层，spec §3.2 / §6 AC）。 */
export const resolveSecret: SecretResolver = credentialStore.resolve;
