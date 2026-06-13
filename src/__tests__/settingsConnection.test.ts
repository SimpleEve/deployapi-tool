import { describe, expect, it, vi } from "vitest";
import type { CredentialStore, ProbeResult } from "../lib/credentialStore";
import type { DeployNewApiFetch } from "../lib/deployNewApiClient";
import type { DeployToolState, LoadError } from "../lib/models";
import type { DeployToolStateService } from "../lib/stateService";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import {
  backendLabelKeyFor,
  buildVerifyResultView,
  isHalfConfigured,
  mapCredentialStatus,
  mapLoadErrorKind,
  validateBaseUrl,
  verifyConnectionFromForm,
} from "../lib/settingsConnection";

// 防御性：连接编排/纯逻辑绝不触真实 Tauri invoke / 真实 OS keychain（AC-L1）。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

/** 明文哨兵——零泄露断言据此扫返回值/错误/被调用 fake 的入参（AC-L2）。 */
const PLAINTEXT = "PLAINTEXT-SENTINEL-must-never-leak-AccessToken-9999";
const CANONICAL_REF = "secure:deploy-newapi/access-token";
const EXISTING_REF = "secure:deploy-newapi/access-token";

// ---------------------------------------------------------------------------
// TODO-G2 · Base URL 本地预校验（AC-3 / P1-4）
// ---------------------------------------------------------------------------

describe("validateBaseUrl (P1-4: non-empty + http(s) scheme, no connectivity)", () => {
  it("rejects empty / whitespace-only as not-ok with a message key", () => {
    // 契约：空 Base URL 不可发下游——返回 {ok:false} 携内联错误 key。
    expect(validateBaseUrl("")).toEqual({ ok: false, messageKey: "settings.baseUrlEmpty" });
    expect(validateBaseUrl("   ")).toEqual({ ok: false, messageKey: "settings.baseUrlEmpty" });
  });

  it("rejects strings missing the http(s) scheme", () => {
    expect(validateBaseUrl("direct.deploy-api.com")).toEqual({
      ok: false,
      messageKey: "settings.baseUrlProtocol",
    });
    expect(validateBaseUrl("ftp://x")).toMatchObject({ ok: false });
    expect(validateBaseUrl("//x")).toMatchObject({ ok: false });
  });

  it("accepts http:// and https:// (case-insensitive), tolerating surrounding whitespace", () => {
    expect(validateBaseUrl("https://x")).toEqual({ ok: true });
    expect(validateBaseUrl("http://localhost:3000")).toEqual({ ok: true });
    expect(validateBaseUrl("  https://direct.deploy-api.com  ")).toEqual({ ok: true });
    expect(validateBaseUrl("HTTPS://X")).toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// TODO-G2 · 凭据存储状态矩阵（G6，AC-6/7/8）
// ---------------------------------------------------------------------------

const probe = (available: boolean, platform = "windows"): ProbeResult => ({ available, platform });

describe("mapCredentialStatus (G6 matrix: unavailable != absent, blocksStore)", () => {
  it("maps a healthy probe + stored ref to a distinct green 'stored' view (AC-6)", () => {
    const view = mapCredentialStatus({ probe: probe(true), stored: true });
    expect(view.kind).toBe("stored");
    expect(view.tone).toBe("green");
    expect(view.labelKey).toBe("settings.credStored");
    expect(view.blocksStore).toBe(false);
    expect(view.backendLabelKey).toBe("settings.credBackendWin");
  });

  it("maps a healthy probe + no ref to amber 'absent' (NOT an error)", () => {
    const view = mapCredentialStatus({ probe: probe(true), stored: false });
    expect(view.kind).toBe("absent");
    expect(view.tone).toBe("amber");
    expect(view.blocksStore).toBe(false);
  });

  it("CRITICAL (AC-7): probe.available=false → 'unavailable', NEVER 'absent', and blocks store", () => {
    const view = mapCredentialStatus({ probe: probe(false), stored: false });
    expect(view.kind).toBe("unavailable");
    expect(view.kind).not.toBe("absent");
    expect(view.tone).toBe("red");
    expect(view.blocksStore).toBe(true);
    expect(view.guidanceKey).toBe("settings.credUnavailableHint");
  });

  it("unavailable wins even if a stored ref existed (locked keychain ≠ not saved)", () => {
    const view = mapCredentialStatus({ probe: probe(false), stored: true });
    expect(view.kind).toBe("unavailable");
    expect(view.blocksStore).toBe(true);
  });

  it("maps denied / invalid_ref / not_found / unknown to distinct views (AC-8)", () => {
    const denied = mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "denied" });
    expect(denied.kind).toBe("denied");
    expect(denied.tone).toBe("red");
    expect(denied.blocksStore).toBe(true);
    expect(denied.guidanceKey).toBe("settings.credDeniedHint");

    const invalid = mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "invalid_ref" });
    expect(invalid.kind).toBe("invalid_ref");
    expect(invalid.blocksStore).toBe(false);
    expect(invalid.guidanceKey).toBe("settings.credInvalidRefHint");

    const missing = mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "not_found" });
    expect(missing.kind).toBe("not_found");
    expect(missing.tone).toBe("amber");
    expect(missing.guidanceKey).toBe("settings.credNotFoundHint");

    const unknown = mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "unknown" });
    expect(unknown.kind).toBe("unknown");
    expect(unknown.tone).toBe("red");

    // 四态彼此 kind 不同，且均不与 stored 混淆。
    const kinds = new Set([denied.kind, invalid.kind, missing.kind, unknown.kind, "stored"]);
    expect(kinds.size).toBe(5);
  });

  it("derives backend label key from probe.platform substrings (impl-time mapping)", () => {
    expect(backendLabelKeyFor("windows")).toBe("settings.credBackendWin");
    expect(backendLabelKeyFor("Win Credential Manager")).toBe("settings.credBackendWin");
    expect(backendLabelKeyFor("macos")).toBe("settings.credBackendMac");
    expect(backendLabelKeyFor("darwin keychain")).toBe("settings.credBackendMac");
    expect(backendLabelKeyFor("linux-secret-service")).toBe("settings.credBackendGeneric");
    expect(backendLabelKeyFor(undefined)).toBe("settings.credBackendGeneric");
  });
});

// ---------------------------------------------------------------------------
// 修 token UX 误导 · token 字段「落存/未落存」分叉的 load-bearing 信号（credStatus.kind）
// ---------------------------------------------------------------------------

describe("token field fork signal (stored vs absent drives input-vs-masked render)", () => {
  // 契约：ConnectionSettings 据 mapCredentialStatus(...).kind 分叉 token 字段渲染——
  //  · "absent"（probe 健康、无 ref、无 error）→ 直接渲染 token 输入框（未落存不假装有 token）+ 触发空校验引导；
  //  · "stored" → 打码只读 ••••（绝不回显）；
  //  · 存储不可用/被拒/invalid_ref/not_found/unknown → 既非 absent 亦非 stored，维持只读 + 由 credStatus 自呈现。
  // 本测试在纯层钉死「哪个 kind = 直接填」的判定信号，组件分叉表达式即据此（不爬 DOM，合 §6/R6）。
  it("healthy probe + no ref → 'absent' (the ONLY render-input-directly / show-needs-token-guidance signal)", () => {
    const view = mapCredentialStatus({ probe: probe(true), stored: false });
    expect(view.kind).toBe("absent");
    // absent 是「直接填」唯一信号：未落存不是错误态、blocksStore=false（健康存储照常落存）。
    expect(view.blocksStore).toBe(false);
  });

  it("stored / unavailable / denied / not_found are all NON-absent → keep masked readonly (never the bare input fork)", () => {
    expect(mapCredentialStatus({ probe: probe(true), stored: true }).kind).toBe("stored");
    // 存储不可用：绝非 absent（locked keychain ≠ 未落存）——不可被「直接填」分叉/空校验引导覆盖。
    expect(mapCredentialStatus({ probe: probe(false), stored: false }).kind).not.toBe("absent");
    expect(mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "denied" }).kind).not.toBe("absent");
    expect(mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "not_found" }).kind).not.toBe("absent");
    expect(mapCredentialStatus({ probe: probe(true), stored: false, lastErrorKind: "invalid_ref" }).kind).not.toBe("absent");
  });
});

// ---------------------------------------------------------------------------
// TODO-G2 · 半配置判定（AC-9 / P1-2）
// ---------------------------------------------------------------------------

describe("isHalfConfigured (P1-2: stored-this-attempt AND verify failed)", () => {
  it("is true only when token was stored this attempt AND loadState is error", () => {
    expect(isHalfConfigured({ tokenStoredThisAttempt: true, loadState: "error" })).toBe(true);
  });

  it("is false when verify succeeded, or token was not stored this attempt", () => {
    expect(isHalfConfigured({ tokenStoredThisAttempt: true, loadState: "success" })).toBe(false);
    expect(isHalfConfigured({ tokenStoredThisAttempt: false, loadState: "error" })).toBe(false);
    expect(isHalfConfigured({ tokenStoredThisAttempt: false, loadState: "success" })).toBe(false);
    expect(isHalfConfigured({ tokenStoredThisAttempt: true, loadState: "loading" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TODO-S4 · 连接分类错误映射 + 结果呈现模型（AC-4/5/9）
// ---------------------------------------------------------------------------

describe("mapLoadErrorKind (8-kind: auth distinct from network, never generic)", () => {
  it("distinguishes auth from network (AC-4/AC-5)", () => {
    const auth = mapLoadErrorKind("auth");
    const network = mapLoadErrorKind("network");
    expect(auth.labelKey).toBe("settings.errAuth");
    expect(network.labelKey).toBe("settings.errNetwork");
    expect(auth.labelKey).not.toBe(network.labelKey);
  });

  it("covers the remaining kinds and falls back to a labelled unknown (not generic 'failed')", () => {
    expect(mapLoadErrorKind("permission").labelKey).toBe("settings.errPermission");
    expect(mapLoadErrorKind("quota").labelKey).toBe("settings.errQuota");
    expect(mapLoadErrorKind("timeout").labelKey).toBe("settings.errTimeout");
    expect(mapLoadErrorKind("model_unavailable").labelKey).toBe("settings.errModel");
    expect(mapLoadErrorKind("server").labelKey).toBe("settings.errServer");
    expect(mapLoadErrorKind("totally-unseen").labelKey).toBe("settings.errUnknown");
  });
});

describe("buildVerifyResultView (S4: success balance / classified error / half-config; never clears form)", () => {
  const server = { lastVerifiedAt: "2026-06-06T08:00:00.000Z" };

  it("verified → green success + balance + lastVerifiedAt", () => {
    const balance = {
      currentGroup: "claude-prod",
      usedQuota: 0,
      remainQuota: 1,
      requestCount: 0,
      unlimitedQuota: false,
      quotaPerUnit: 500000,
      usedUsd: 1,
      remainingUsd: 42,
    };
    const view = buildVerifyResultView({ status: "verified", server, balance });
    expect(view.tone).toBe("green");
    expect(view.labelKey).toBe("settings.verifiedOk");
    expect(view.balance?.remainingUsd).toBe(42);
    expect(view.lastVerifiedAt).toBe(server.lastVerifiedAt);
    expect(view.halfConfigured).toBe(false);
  });

  it("verify-failed → red, classified error label, redacted detail, NOT half-config", () => {
    const loadError: LoadError = { kind: "auth", message: "401 unauthorized" };
    const view = buildVerifyResultView({ status: "verify-failed", server, loadError });
    expect(view.tone).toBe("red");
    expect(view.errorLabelKey).toBe("settings.errAuth");
    expect(view.detail).toBe("401 unauthorized");
    expect(view.halfConfigured).toBe(false);
    // 最近校验时间维持快照旧值（不前进）。
    expect(view.lastVerifiedAt).toBe(server.lastVerifiedAt);
  });

  it("half-configured → amber half-config label + classified error + lastVerifiedAt unchanged", () => {
    const loadError: LoadError = { kind: "network", message: "ECONNREFUSED" };
    const view = buildVerifyResultView({ status: "half-configured", server, loadError });
    expect(view.tone).toBe("amber");
    expect(view.labelKey).toBe("settings.halfConfigured");
    expect(view.errorLabelKey).toBe("settings.errNetwork");
    expect(view.halfConfigured).toBe(true);
    expect(view.lastVerifiedAt).toBe(server.lastVerifiedAt);
  });

  it("store-failed → red save-failed label; verifying → cyan in-progress; idle → never-verified", () => {
    expect(buildVerifyResultView({ status: "store-failed", server }).labelKey).toBe("settings.storeFailed");
    expect(buildVerifyResultView({ status: "verifying", server }).tone).toBe("cyan");
    expect(buildVerifyResultView({ status: "idle", server }).labelKey).toBe("settings.neverVerified");
  });

  it("needs-token (empty-verify guard) → amber guidance, NO balance/error, lastVerifiedAt unchanged", () => {
    // 契约（修 token UX 误导）：用户没填新 token 且 keychain 未落存时点「校验连接」→ 引导态。
    // 必带文字标签 + 引导文案；amber（引导色，非红错误）；不前进 lastVerifiedAt；无 balance/分类错误。
    const view = buildVerifyResultView({ status: "needs-token", server });
    expect(view.status).toBe("needs-token");
    expect(view.tone).toBe("amber");
    expect(view.labelKey).toBe("settings.needToken");
    expect(view.guidanceKey).toBe("settings.needTokenFirst");
    expect(view.errorLabelKey).toBeUndefined();
    expect(view.balance).toBeUndefined();
    expect(view.halfConfigured).toBe(false);
    expect(view.lastVerifiedAt).toBe(server.lastVerifiedAt);
  });
});

// ---------------------------------------------------------------------------
// TODO-S1 · 「校验连接」编排（fork A） + 明文零泄露（AC-1/2/L2, AC-2 不重落）
// ---------------------------------------------------------------------------

type ServiceHandle = Pick<DeployToolStateService, "updateServerProfile" | "loadFromServer">;

interface Handles {
  credential: Pick<CredentialStore, "store" | "resolve">;
  service: ServiceHandle;
  /** 同一组 mock 实例（用于断言调用次数/入参）；与 service/credential 指向同一函数。 */
  store: ReturnType<typeof vi.fn>;
  updateServerProfile: ReturnType<typeof vi.fn>;
  loadFromServer: ReturnType<typeof vi.fn>;
}

const makeHandles = (opts: {
  loadStateAfter: DeployToolState["loadState"];
  loadError?: LoadError;
}): Handles => {
  let storedPlaintext = "";
  const store = vi.fn(async (_ns: string, _id: string, plaintext: string) => {
    storedPlaintext = plaintext;
    return CANONICAL_REF;
  });
  const resolve = vi.fn(async (_secretRef: string) => storedPlaintext);
  const updateServerProfile = vi.fn((patch: Partial<DeployToolState["server"]>) => stateWith(patch));
  const loadFromServer = vi.fn(async () => ({
    ...createMockDeployNewApiState(),
    loadState: opts.loadStateAfter,
    lastLoadError: opts.loadError,
  }));
  return {
    credential: { store, resolve } as unknown as Pick<CredentialStore, "store" | "resolve">,
    service: { updateServerProfile, loadFromServer } as unknown as ServiceHandle,
    store,
    updateServerProfile,
    loadFromServer,
  };
};

const stateWith = (patch: Partial<DeployToolState["server"]>): DeployToolState => {
  const base = createMockDeployNewApiState();
  return { ...base, server: { ...base.server, ...patch } };
};

const makeVerifyFetch = (status = 200, body: unknown = { success: true, data: { id: 1 } }) =>
  vi.fn<DeployNewApiFetch>(async (_input, _init) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

describe("verifyConnectionFromForm (fork A: store → updateServerProfile(ref-only) → loadFromServer)", () => {
  it("token edited + verify success: checks draft token without storing or updating profile", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({ loadStateAfter: "success" });
    const fetch = makeVerifyFetch();
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: PLAINTEXT,
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
      fetch,
    });

    expect(result.outcome).toBe("verified");
    expect(result.tokenStoredThisAttempt).toBe(false);
    expect(store).not.toHaveBeenCalled();
    expect(updateServerProfile).not.toHaveBeenCalled();
    expect(loadFromServer).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("https://x/api/user/self");
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      authorization: `Bearer ${PLAINTEXT}`,
      "New-Api-User": "u1",
    });
  });

  it("normalizes pasted Authorization/Bearer access token text before verify-only fetch", async () => {
    const { credential, service, store } = makeHandles({ loadStateAfter: "success" });
    const fetch = makeVerifyFetch();
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: "  Authorization: Bearer ACCESS-TOKEN-123  ",
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
      fetch,
    });

    expect(result.outcome).toBe("verified");
    expect(store).not.toHaveBeenCalled();
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      authorization: "Bearer ACCESS-TOKEN-123",
    });
  });

  it("AC-2: token NOT edited → store NOT called; reuses existing ref; loadFromServer still runs", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({ loadStateAfter: "success" });
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      tokenEdited: false,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
    });

    expect(result.outcome).toBe("verified");
    expect(store).not.toHaveBeenCalled();
    expect(updateServerProfile.mock.calls[0][0].accessTokenRef).toBe(EXISTING_REF);
    expect(loadFromServer).toHaveBeenCalledTimes(1);
  });

  it("token edited verify does not touch credential store", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({
      loadStateAfter: "success",
    });
    const fetch = makeVerifyFetch();
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: PLAINTEXT,
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
      fetch,
    });

    expect(result.outcome).toBe("verified");
    expect(result.tokenStoredThisAttempt).toBe(false);
    expect(store).not.toHaveBeenCalled();
    expect(updateServerProfile).not.toHaveBeenCalled();
    expect(loadFromServer).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT);
  });

  it("tokenEdited && blocksStore still verifies draft token without touching credential store", async () => {
    // 契约（AC-7 不变量下沉编排层）：凭据存储不可用/被拒时，纯函数自身**绝不**调用 store——
    // 不静默向锁定钥匙串落空、不依赖组件层先行拦截，被任意调用方直调亦安全。
    const blocked = makeHandles({ loadStateAfter: "success" });
    const fetch = makeVerifyFetch();
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: PLAINTEXT,
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      blocksStore: true,
      blockedStoreErrorKind: "denied",
      credential: blocked.credential,
      service: blocked.service,
      fetch,
    });

    expect(result.outcome).toBe("verified");
    expect(result.tokenStoredThisAttempt).toBe(false);
    // 核心防御断言：store 绝未被调用（mock.calls 为空）。
    expect(blocked.store).not.toHaveBeenCalled();
    expect(blocked.store.mock.calls).toHaveLength(0);
    // 阻断 ⇒ 既未写连接档、也未探活；且阻断路径零明文外泄。
    expect(blocked.updateServerProfile).not.toHaveBeenCalled();
    expect(blocked.loadFromServer).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT);
  });

  it("draft token verify failure → verify-failed (not half-configured)", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({
      loadStateAfter: "success",
    });
    const fetch = makeVerifyFetch(401, { error: "Unauthorized" });
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: PLAINTEXT,
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
      fetch,
    });

    expect(result.outcome).toBe("verify-failed");
    expect(result.tokenStoredThisAttempt).toBe(false);
    expect(result.loadError?.kind).toBe("auth");
    expect(store).not.toHaveBeenCalled();
    expect(updateServerProfile).not.toHaveBeenCalled();
    expect(loadFromServer).not.toHaveBeenCalled();
  });

  it("verify failure WITHOUT token edit → verify-failed (not half-configured)", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({
      loadStateAfter: "error",
      loadError: { kind: "network", message: "down" },
    });
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      tokenEdited: false,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
    });
    expect(result.outcome).toBe("verify-failed");
    expect(result.tokenStoredThisAttempt).toBe(false);
  });

  it("AC-L2 (hard): plaintext appears only at verify fetch boundary", async () => {
    const { credential, service, store, updateServerProfile, loadFromServer } = makeHandles({ loadStateAfter: "success" });
    const fetch = makeVerifyFetch();
    const result = await verifyConnectionFromForm({
      baseUrl: "https://x",
      userId: "u1",
      plaintextToken: PLAINTEXT,
      tokenEdited: true,
      existingSecretRef: EXISTING_REF,
      credential,
      service,
      fetch,
    });

    // updateServerProfile 与 loadFromServer 的全部入参里零明文。
    const allServiceArgs = JSON.stringify([
      updateServerProfile.mock.calls,
      loadFromServer.mock.calls,
    ]);
    expect(allServiceArgs).not.toContain(PLAINTEXT);
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT);
    expect(store).not.toHaveBeenCalled();

    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({
      authorization: `Bearer ${PLAINTEXT}`,
    });
  });
});
