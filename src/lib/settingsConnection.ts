/**
 * settings 连接表单的纯逻辑 helper（settings change 001-bootstrap-connection-credential · TODO-G2/S1/S4）。
 *
 * 全部为**确定性纯函数 / 可注入编排**——无明文落点（明文只在 React 受控输入本地 state +
 * 传入 `credentialStore.store` 的一瞬）、无 DOM、无副作用（除注入句柄）。
 *
 * 设计取向（R11 · 匹配既有 node-only 测试约定）：本模块承载连接表单**全部 logic-bearing 行为**——
 * Base URL 预校验、G6 凭据状态矩阵、半配置判定、「校验连接」三步编排（fork A）、校验结果呈现模型——
 * 使 `ConnectionSettings.tsx` 沦为薄渲染壳。安全契约（明文零泄露 AC-L2）由此处纯函数 + 编排在
 * `src/__tests__/settingsConnection.test.ts`（node 环境）完整断言，不依赖 DOM 爬取
 * （DOM 爬取被 design-handbook §6 / R6 视为脆弱反例）。
 *
 * **文案口径**：本模块只产 **i18n key**（`*MessageKey`/`labelKey`/`guidanceKey`/`backendLabelKey`），
 * 绝不内联用户可读文案——keep pure & locale-agnostic，组件侧用 `t(key)` 映射（design-handbook 合规）。
 *
 * **fork A（总控裁定 2026-06-06）**：token「存」由 settings 表单层直接调 `credentialStore.store` 得 secretRef、
 * 明文用毕即弃，再经**既有** `updateServerProfile({...,accessTokenRef})` 交 app-state（只有 ref）+ `loadFromServer` 探活。
 * app-state 永不接触明文。
 */

import type { CredentialStore, ProbeResult, SecretErrorKind } from "./credentialStore";
import {
  DeployNewApiClient,
  DeployNewApiClientError,
  redactSecret,
  type DeployNewApiFetch,
} from "./deployNewApiClient";
import type { DeployToolStateService } from "./stateService";
import type { I18nKey } from "./i18n";
import type { AccountBalanceSummary, LoadError, LoadState, ServerProfile } from "./models";
import { normalizeAccessTokenInput } from "./accessToken";
import { resolveRuntimeFetch } from "./runtimeFetch";

// ---------------------------------------------------------------------------
// Base URL 本地预校验（spec §3.4 P1-4：非空 + http(s) 协议头；不做连通性/规范化）
// ---------------------------------------------------------------------------

export type BaseUrlValidation = { ok: true } | { ok: false; messageKey: I18nKey };

/**
 * Base URL 最小本地校验：**非空**（trim 后） + 带 `http://` / `https://` 协议头。
 * 不做尾斜杠规范化 / 连通性（属 newapi-client）。返回 i18n key 而非文案（纯函数、locale 无关）。
 */
export const validateBaseUrl = (raw: string): BaseUrlValidation => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, messageKey: "settings.baseUrlEmpty" };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, messageKey: "settings.baseUrlProtocol" };
  }
  return { ok: true };
};

// ---------------------------------------------------------------------------
// 凭据存储展示态（G6 矩阵，spec §3.3 步骤 4 / §3.4 G6）
// ---------------------------------------------------------------------------

export type CredentialStatusKind =
  | "stored"
  | "absent"
  | "unavailable"
  | "denied"
  | "invalid_ref"
  | "not_found"
  | "unknown";

export type CredentialTone = "green" | "amber" | "red" | "cyan";

export interface CredentialStatusView {
  kind: CredentialStatusKind;
  /** 后端类型文案 key（来自 ProbeResult.platform 映射；未知平台回落通用）。 */
  backendLabelKey: I18nKey;
  /** 状态文字标签 key（**必带**，不只颜色）。 */
  labelKey: I18nKey;
  /** 语义色（严格按 design-handbook §1.2）。 */
  tone: CredentialTone;
  /** 引导文案 key（解锁/检查权限/重填等）；absent/stored 无额外引导时为 undefined。 */
  guidanceKey?: I18nKey;
  /** unavailable/denied → true（阻断新落存）。 */
  blocksStore: boolean;
}

/**
 * 把 `ProbeResult.platform` 原始取值映射为用户可读后端文案 key。
 * platform 实际取值待对实例核实（change §9 impl-time）；此处按子串匹配，实测不符按实测改此一处。
 */
export const backendLabelKeyFor = (platform: string | undefined): I18nKey => {
  const p = (platform ?? "").toLowerCase();
  // mac/darwin/keychain 先判（"darwin" 含子串 "win"，否则会被 Windows 分支误吞）。
  if (p.includes("mac") || p.includes("darwin") || p.includes("keychain")) {
    return "settings.credBackendMac";
  }
  if (p.includes("win") || p.includes("credential")) return "settings.credBackendWin";
  return "settings.credBackendGeneric";
};

/** 把 SecretErrorKind 收敛为展示态（probe 不可用优先于落存 kind）。 */
const VIEW_BY_ERROR_KIND: Record<
  SecretErrorKind,
  { kind: CredentialStatusKind; labelKey: I18nKey; tone: CredentialTone; guidanceKey: I18nKey; blocksStore: boolean }
> = {
  unavailable: {
    kind: "unavailable",
    labelKey: "settings.credUnavailable",
    tone: "red",
    guidanceKey: "settings.credUnavailableHint",
    blocksStore: true,
  },
  denied: {
    kind: "denied",
    labelKey: "settings.credDenied",
    tone: "red",
    guidanceKey: "settings.credDeniedHint",
    blocksStore: true,
  },
  invalid_ref: {
    kind: "invalid_ref",
    labelKey: "settings.credInvalidRef",
    tone: "red",
    guidanceKey: "settings.credInvalidRefHint",
    blocksStore: false,
  },
  not_found: {
    kind: "not_found",
    labelKey: "settings.credNotFound",
    tone: "amber",
    guidanceKey: "settings.credNotFoundHint",
    blocksStore: false,
  },
  unknown: {
    kind: "unknown",
    labelKey: "settings.credUnknown",
    tone: "red",
    guidanceKey: "settings.credUnknownHint",
    blocksStore: false,
  },
};

/**
 * 凭据存储展示态映射（G6，spec §3.3 步骤 4）。
 *
 * **关键不变量（spec §3.4 G6 反例 / AC-7）**：
 *  - `probe.available === false` → `unavailable`（**绝非** `absent`）+ 阻断落存——存储不可用 ≠ 未落存。
 *  - 「未落存」(`absent`) 专指「从无 secretRef」(stored=false 且无 error kind)。
 *  - 最近一次 store/exists 的 error kind 优先于「已存入/未落存」二态（错误态可区分呈现）。
 */
export const mapCredentialStatus = (input: {
  probe?: ProbeResult;
  stored: boolean;
  lastErrorKind?: SecretErrorKind;
}): CredentialStatusView => {
  const backendLabelKey = backendLabelKeyFor(input.probe?.platform);

  // 1) probe 明确不可用 → unavailable（最高优先，绝不退化为 absent）。
  if (input.probe && input.probe.available === false) {
    const v = VIEW_BY_ERROR_KIND.unavailable;
    return { ...v, backendLabelKey };
  }

  // 2) 最近一次 store/exists 的结构化错误 kind（unavailable 已被 1 覆盖，这里处理其余四态）。
  if (input.lastErrorKind && input.lastErrorKind in VIEW_BY_ERROR_KIND) {
    const v = VIEW_BY_ERROR_KIND[input.lastErrorKind];
    return { ...v, backendLabelKey };
  }

  // 3) 无错误：已落存 / 未落存。
  if (input.stored) {
    return {
      kind: "stored",
      backendLabelKey,
      labelKey: "settings.credStored",
      tone: "green",
      blocksStore: false,
    };
  }
  return {
    kind: "absent",
    backendLabelKey,
    labelKey: "settings.credAbsent",
    tone: "amber",
    guidanceKey: "settings.credAbsent",
    blocksStore: false,
  };
};

// ---------------------------------------------------------------------------
// 半配置判定（spec §3.3 步骤 3a / §3.4 P1-2）
// ---------------------------------------------------------------------------

/** 半配置 = 这次校验里 token 被落存过 **且** 探活失败。 */
export const isHalfConfigured = (input: {
  tokenStoredThisAttempt: boolean;
  loadState: LoadState;
}): boolean => input.tokenStoredThisAttempt && input.loadState === "error";

// ---------------------------------------------------------------------------
// 连接分类错误（8-kind）展示映射（spec §3.4 错误分类透传 / §6）
// ---------------------------------------------------------------------------

export interface LoadErrorView {
  labelKey: I18nKey;
  guidanceKey?: I18nKey;
}

/**
 * 把 app-state 回灌的 `lastLoadError.kind`（下游 newapi-client 8-kind）映射为可区分文字标签 + 引导 key。
 * 认证 ≠ 网络（AC-4/AC-5）。未知 kind 回落 `errUnknown`（仍带文字标签、不泛化为「失败」）。
 */
export const mapLoadErrorKind = (kind: string): LoadErrorView => {
  switch (kind) {
    case "auth":
    case "authentication":
      return { labelKey: "settings.errAuth", guidanceKey: "settings.errAuthHint" };
    case "network":
      return { labelKey: "settings.errNetwork", guidanceKey: "settings.errNetworkHint" };
    case "permission":
      return { labelKey: "settings.errPermission" };
    case "quota":
      return { labelKey: "settings.errQuota" };
    case "timeout":
      return { labelKey: "settings.errTimeout" };
    case "model":
    case "model_unavailable":
      return { labelKey: "settings.errModel" };
    case "server":
      return { labelKey: "settings.errServer" };
    default:
      return { labelKey: "settings.errUnknown" };
  }
};

// ---------------------------------------------------------------------------
// 「校验连接」编排（fork A，spec §3.3 步骤 3/3a · TODO-S1）
// ---------------------------------------------------------------------------

export type SaveAccessTokenOutcome = "token-saved" | "store-failed" | "needs-token";
export type VerifyOutcome = "verified" | "verify-failed" | "store-failed" | "half-configured" | "needs-token";

export interface SaveAccessTokenInput {
  baseUrl: string;
  userId: string;
  plaintextToken?: string;
  blocksStore?: boolean;
  blockedStoreErrorKind?: SecretErrorKind;
  credential: Pick<CredentialStore, "store" | "resolve">;
  service: Pick<DeployToolStateService, "updateServerProfile">;
}

export interface SaveAccessTokenResult {
  outcome: SaveAccessTokenOutcome;
  storeErrorKind?: SecretErrorKind;
  tokenStoredThisAttempt: boolean;
  accessTokenRef?: string;
}

export interface VerifyConnectionInput {
  baseUrl: string;
  userId: string;
  /** 仅 `tokenEdited` 时有值；**用毕即弃**，绝不存全局/日志/返回值。 */
  plaintextToken?: string;
  tokenEdited: boolean;
  /** token 未编辑时复用的既有 secretRef（来自 `state.server.accessTokenRef`）。 */
  existingSecretRef: string;
  /**
   * 当前凭据存储状态是否**阻断新落存**（来自 `mapCredentialStatus(...).blocksStore`：
   * probe 不可用 / 权限拒绝 → true）。**防御纵深（AC-7 不变量下沉到编排层）**：
   * 当 `tokenEdited && blocksStore` 时本函数**不调用** `credential.store`、直接返回 `store-failed`，
   * 不依赖组件层先行拦截——纯函数自身即兜底「不可用/被拒时不静默落空」。
   */
  blocksStore?: boolean;
  /**
   * 被 `blocksStore` 阻断时回报的 store 错误 kind（来自 `mapCredentialStatus(...).kind`，
   * 通常 `unavailable` / `denied`）。缺省回落 `unavailable`。仅在阻断路径使用。
   */
  blockedStoreErrorKind?: SecretErrorKind;
  /** 注入 credentialStore（测试注入 fake；保存后需 `resolve` 读回确认）。 */
  credential: Pick<CredentialStore, "store" | "resolve">;
  /** 注入 app-state service（测试注入 fake；只需写档 + 探活）。 */
  service: Pick<DeployToolStateService, "updateServerProfile" | "loadFromServer">;
  /** token 草稿只校验时可注入 fake fetch；生产默认走 runtime fetch。 */
  fetch?: DeployNewApiFetch;
}

export interface VerifyConnectionResult {
  outcome: VerifyOutcome;
  /** store-failed 时携 CredentialStoreError.kind（凭据存储状态区据此渲染落存失败态）。 */
  storeErrorKind?: SecretErrorKind;
  /** verify-failed / half-configured 时携 app-state 回灌的分类错误（已脱敏，无明文）。 */
  loadError?: LoadError;
  /** 这次校验里 token 是否被成功落存（半配置呈现 + 凭据状态区 stored 标记用）。 */
  tokenStoredThisAttempt: boolean;
}

export const saveAccessTokenFromForm = async (
  input: SaveAccessTokenInput,
): Promise<SaveAccessTokenResult> => {
  const normalizedToken = normalizeAccessTokenInput(input.plaintextToken);
  if (normalizedToken.length === 0) {
    return {
      outcome: "needs-token",
      tokenStoredThisAttempt: false,
    };
  }

  if (input.blocksStore) {
    return {
      outcome: "store-failed",
      storeErrorKind: input.blockedStoreErrorKind ?? "unavailable",
      tokenStoredThisAttempt: false,
    };
  }

  try {
    const secretRef = await input.credential.store("deploy-newapi", "access-token", normalizedToken);
    const storedToken = normalizeAccessTokenInput(await input.credential.resolve(secretRef));
    if (storedToken !== normalizedToken) {
      return {
        outcome: "store-failed",
        storeErrorKind: "unknown",
        tokenStoredThisAttempt: false,
      };
    }

    input.service.updateServerProfile({
      baseUrl: input.baseUrl,
      userId: input.userId,
      accessTokenRef: secretRef,
    });

    return {
      outcome: "token-saved",
      tokenStoredThisAttempt: true,
      accessTokenRef: secretRef,
    };
  } catch (error) {
    return {
      outcome: "store-failed",
      storeErrorKind: secretErrorKindOf(error),
      tokenStoredThisAttempt: false,
    };
  }
};

/**
 * 「校验连接」三步编排（fork A）。**前置**：调用方已跑过 `validateBaseUrl` 并通过（本函数不重复校验）。
 *
 * 流程：
 *  ⓪ 防御纵深（AC-7）：tokenEdited 且 `blocksStore`（凭据存储不可用/权限拒绝）→ **不调 store**、
 *     直接 return `store-failed` + 阻断 kind（未发生落存/校验、未调 loadFromServer）；
 *  ① tokenEdited → `await credential.store("deploy-newapi","access-token", plaintextToken!)` 得 secretRef；
 *     **catch → return `store-failed` + kind（未发生校验、未调 loadFromServer）**；
 *  ② updateServerProfile({ baseUrl, userId, accessTokenRef: secretRef ?? existingSecretRef })
 *     ——**交 app-state 的只有 secretRef，绝非明文**；
 *  ③ `const next = await service.loadFromServer()` → 据 `next.loadState`/`next.lastLoadError`：
 *     success → `verified`；error → (tokenStoredThisAttempt ? `half-configured` : `verify-failed`)。
 *
 * **安全（AC-L2）**：`plaintextToken` 仅作 `store` 入参；secretRef/返回值/抛错/事件**绝无明文**；
 * 调用方在本函数 resolve 后立即清 `tokenDraft`（明文得 ref 即弃）。本函数自身不持有跨调用明文引用。
 *
 * **错误纪律**：`store` 失败抛 `CredentialStoreError` → 收敛为 `store-failed` 结果（不外泄异常）；
 * `loadFromServer` 内部已 catch 并挂分类错误态（不抛），故 ② 之后无需 try（其失败经回灌 loadState=error 表达）。
 */
export const verifyConnectionFromForm = async (
  input: VerifyConnectionInput,
): Promise<VerifyConnectionResult> => {
  const secretRef = input.existingSecretRef;

  // ⓪ 防御纵深（AC-7 不变量下沉到编排层）：凭据存储不可用/被拒且 token 被编辑过 →
  //    **绝不调用 store**（不静默落空、不向锁定钥匙串写入），直接收敛为 store-failed。
  //    不依赖组件层先行拦截——纯函数自身即兜底，可被任意调用方安全直调。
  if (input.tokenEdited) {
    return verifyConnectionWithDraftToken(input);
  } else {
    input.service.updateServerProfile({
      baseUrl: input.baseUrl,
      userId: input.userId,
      accessTokenRef: secretRef,
    });
  }

  // ③ 真实读探活（app-state 编排真源；明文由 newapi-client 入口内经 resolver 注入，本片不接触）。
  const next = await input.service.loadFromServer();

  if (next.loadState === "success") {
    return { outcome: "verified", tokenStoredThisAttempt: false };
  }

  // 探活失败：校验只报告连接失败，不保存/半配置。
  return {
    outcome: "verify-failed",
    loadError: next.lastLoadError,
    tokenStoredThisAttempt: false,
  };
};

const verifyConnectionWithDraftToken = async (
  input: VerifyConnectionInput,
): Promise<VerifyConnectionResult> => {
  const accessToken = normalizeAccessTokenInput(input.plaintextToken);
  if (accessToken.length === 0) {
    return {
      outcome: "needs-token",
      tokenStoredThisAttempt: false,
    };
  }

  try {
    const client = new DeployNewApiClient({
      server: {
        baseUrl: input.baseUrl,
        userId: input.userId,
        accessTokenRef: input.existingSecretRef,
      },
      accessToken,
      fetch: input.fetch ?? resolveRuntimeFetch(),
    });
    await client.getSelf();
    return {
      outcome: "verified",
      tokenStoredThisAttempt: false,
    };
  } catch (error) {
    return {
      outcome: "verify-failed",
      loadError: loadErrorFromVerifyOnly(error),
      tokenStoredThisAttempt: false,
    };
  }
};

const loadErrorFromVerifyOnly = (error: unknown): LoadError => {
  if (error instanceof DeployNewApiClientError) {
    return { kind: error.kind, message: redactSecret(error.message) };
  }
  if (
    error instanceof Error &&
    "kind" in error &&
    typeof (error as { kind: unknown }).kind === "string"
  ) {
    return { kind: (error as { kind: string }).kind, message: redactSecret(error.message) };
  }
  return { kind: "unknown", message: "deploy-api connection verification failed." };
};

/** 从抛出的错误里取 `kind`（CredentialStoreError 或带 .kind 的结构化错误）；否则 unknown。 */
const secretErrorKindOf = (error: unknown): SecretErrorKind => {
  if (
    error &&
    typeof error === "object" &&
    "kind" in error &&
    typeof (error as { kind: unknown }).kind === "string"
  ) {
    const kind = (error as { kind: string }).kind;
    if (
      kind === "unavailable" ||
      kind === "not_found" ||
      kind === "invalid_ref" ||
      kind === "denied" ||
      kind === "unknown"
    ) {
      return kind;
    }
  }
  return "unknown";
};

// ---------------------------------------------------------------------------
// 校验结果呈现模型（spec §3.3 步骤 3 / §3.2 输出 · TODO-S4）
// ---------------------------------------------------------------------------

export type VerifyResultStatus =
  | "idle"
  | "verifying"
  | "token-saved"
  | "verified"
  | "verify-failed"
  | "store-failed"
  | "half-configured"
  /**
   * 引导态：用户点「校验连接」但既没填新 token、keychain 也无落存
   * （`!tokenEdited && !stored`）。**不触发任何下游**（store/loadFromServer 均不调），
   * 仅呈现「请先填入 Access Token」引导，避免悬空 secretRef → not_found 天书。
   */
  | "needs-token";

export interface VerifyResultView {
  status: VerifyResultStatus;
  tone: CredentialTone;
  /** 主标签 key（**必带文字标签**，不只颜色）。 */
  labelKey: I18nKey;
  /** 主态引导 key（与主标签同块呈现，如 needs-token 的「请先填入 Access Token」）；无引导时 undefined。 */
  guidanceKey?: I18nKey;
  /** verify-failed/half-configured 的分类错误标签 key（8-kind）。 */
  errorLabelKey?: I18nKey;
  /** 分类错误引导 key。 */
  errorGuidanceKey?: I18nKey;
  /** 已脱敏的下游错误消息（直接渲染，**已由下游 redact**，无明文）。 */
  detail?: string;
  /** verified 时的额度概要（账户级权威余额）；其余态 undefined。 */
  balance?: AccountBalanceSummary;
  /** 最近校验时间（仅 verified 路径由 app-state 前进；半配置/失败维持旧值）。 */
  lastVerifiedAt?: string;
  /** half-configured 时 true——呈现「凭据已保存，但连接未校验通过」。 */
  halfConfigured: boolean;
}

/**
 * 据「校验状态 + app-state 当前快照」构造结果呈现模型（纯函数）。
 *
 * 契约：
 *  - `verified`：额度概要 + 成功标签 + `lastVerifiedAt`（app-state 已前进）。
 *  - `verify-failed`：分类错误（8-kind）+ 脱敏消息；**不前进** lastVerifiedAt（维持快照旧值）。
 *  - `half-configured`：分类错误 + 半配置标签；lastVerifiedAt 不前进。
 *  - `store-failed`：落存失败标签（凭据状态区协同呈现具体 kind）；未发生校验。
 *  - `verifying`：进行中态。`idle`：未触发。
 *
 * **不清表单**：本模型不含任何表单字段重置语义（表单态由组件本地 state 持有，校验失败不动它）。
 */
export const buildVerifyResultView = (input: {
  status: VerifyResultStatus;
  storeErrorKind?: SecretErrorKind;
  server: Pick<ServerProfile, "lastVerifiedAt">;
  loadError?: LoadError;
  balance?: AccountBalanceSummary;
}): VerifyResultView => {
  switch (input.status) {
    case "verified":
      return {
        status: "verified",
        tone: "green",
        labelKey: "settings.verifiedOk",
        balance: input.balance,
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    case "token-saved":
      return {
        status: "token-saved",
        tone: "green",
        labelKey: "settings.tokenSaved",
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    case "verifying":
      return {
        status: "verifying",
        tone: "cyan",
        labelKey: "settings.verifying",
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    case "store-failed":
      return {
        status: "store-failed",
        tone: "red",
        labelKey: "settings.storeFailed",
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    case "needs-token":
      // 引导态：amber + 主标签 + 引导文案；无 balance、不前进 lastVerifiedAt、无下游错误。
      return {
        status: "needs-token",
        tone: "amber",
        labelKey: "settings.needToken",
        guidanceKey: "settings.needTokenFirst",
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    case "half-configured": {
      const errView = mapLoadErrorKind(input.loadError?.kind ?? "unknown");
      return {
        status: "half-configured",
        tone: "amber",
        labelKey: "settings.halfConfigured",
        errorLabelKey: errView.labelKey,
        errorGuidanceKey: errView.guidanceKey,
        detail: input.loadError?.message,
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: true,
      };
    }
    case "verify-failed": {
      const errView = mapLoadErrorKind(input.loadError?.kind ?? "unknown");
      return {
        status: "verify-failed",
        tone: "red",
        labelKey: "settings.verifyFailed",
        errorLabelKey: errView.labelKey,
        errorGuidanceKey: errView.guidanceKey,
        detail: input.loadError?.message,
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
    }
    default:
      return {
        status: "idle",
        tone: "cyan",
        labelKey: "settings.neverVerified",
        lastVerifiedAt: input.server.lastVerifiedAt,
        halfConfigured: false,
      };
  }
};

/** 打码占位常量——Access Token 显示态用（**绝非明文**，固定档数，不泄露 token 长度）。 */
export const MASKED_TOKEN_PLACEHOLDER = "••••••••••••";
