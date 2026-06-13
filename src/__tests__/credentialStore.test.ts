import { describe, expect, it, vi } from "vitest";
import {
  applyClaudeConfig,
  type FileSystemAdapter,
  type SecretResolver,
} from "../lib/configAdapters";
import { buildClientApplyPlan } from "../lib/clientPlans";
import {
  createCredentialStore,
  CredentialStoreError,
  decodeSecretRef,
  encodeSecretRef,
  isSecureRef,
  normalizeSecretError,
  type CredentialStoreBackend,
  type ProbeResult,
  type SecretNamespace,
} from "../lib/credentialStore";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type { KeySnapshot } from "../lib/models";
import { resolveHomeConfigPaths } from "../lib/platformPaths";

/**
 * 内存后端：忠实模拟 Rust 侧 MemoryBackend / KeyringBackend 的**底层**语义——
 * 它在 codec 之后工作（按 secretRef 解出 namespace/id 做条目寻址），不触真实 OS keychain / 不触真实 invoke。
 * 可选 fault 模式覆盖错误归一（unavailable·locked / unavailable·platform / denied）。
 * 删除幂等（删不存在的条目不报错），与 Rust 侧 KeyringBackend.delete 对 NoEntry 的处理一致。
 */
type Fault = "unavailable_locked" | "unavailable_platform" | "denied" | null;

class MemorySecretBackend implements CredentialStoreBackend {
  readonly entries = new Map<string, string>();
  readonly calls: string[] = [];
  fault: Fault = null;

  private keyFor(secretRef: string): string {
    const { namespace, id } = decodeSecretRef(secretRef);
    return `${namespace}/${id}`;
  }

  private faultError(): CredentialStoreError | null {
    switch (this.fault) {
      case "unavailable_locked":
        return new CredentialStoreError("unavailable", "memory backend locked", {
          reason: "locked",
          recoverable: true,
        });
      case "unavailable_platform":
        return new CredentialStoreError("unavailable", "memory backend platform failure", {
          reason: "platform",
          recoverable: false,
        });
      case "denied":
        return new CredentialStoreError("denied", "memory backend denied");
      default:
        return null;
    }
  }

  async store({
    namespace,
    id,
    plaintext,
  }: {
    namespace: SecretNamespace;
    id: string;
    plaintext: string;
  }): Promise<string> {
    this.calls.push("store");
    const fault = this.faultError();
    if (fault) throw fault;
    this.entries.set(`${namespace}/${id}`, plaintext);
    return `secure:${namespace}/${id}`;
  }

  async resolve({ secretRef }: { secretRef: string }): Promise<string> {
    this.calls.push("resolve");
    const fault = this.faultError();
    if (fault) throw fault;
    const value = this.entries.get(this.keyFor(secretRef));
    if (value === undefined) {
      throw new CredentialStoreError("not_found", "no such entry");
    }
    return value;
  }

  async remove({ secretRef }: { secretRef: string }): Promise<void> {
    this.calls.push("remove");
    const fault = this.faultError();
    if (fault) throw fault;
    this.entries.delete(this.keyFor(secretRef)); // 幂等：删不存在也不报错
  }

  async exists({ secretRef }: { secretRef: string }): Promise<boolean> {
    this.calls.push("exists");
    const fault = this.faultError();
    if (fault) throw fault;
    return this.entries.has(this.keyFor(secretRef));
  }

  async probe(): Promise<ProbeResult> {
    this.calls.push("probe");
    const fault = this.faultError();
    if (fault) {
      return {
        available: false,
        platform: "test",
        reason: fault.reason,
        recoverable: fault.recoverable,
        message: fault.message,
      };
    }
    return { available: true, platform: "test" };
  }
}

const SK = "sk-live-ABCDEFG1234567890";
const ACCESS_TOKEN = "deploy-access-token-PLAINTEXT-xyz";

describe("credentialStore secretRef codec", () => {
  it("encodes (namespace,id) to canonical secure:<ns>/<id> and round-trips", () => {
    // 契约：编解码可逆，且与 mockDeployNewApi 既有取值一字不差对齐。
    expect(encodeSecretRef("deploy-newapi", "access-token")).toBe("secure:deploy-newapi/access-token");
    expect(encodeSecretRef("key", "tok_42")).toBe("secure:key/tok_42");

    expect(decodeSecretRef("secure:deploy-newapi/access-token")).toEqual({
      namespace: "deploy-newapi",
      id: "access-token",
    });
    expect(decodeSecretRef("secure:key/tok_42")).toEqual({ namespace: "key", id: "tok_42" });
  });

  it("matches the existing mock secretRef values exactly", () => {
    const state = createMockDeployNewApiState();
    expect(state.server.accessTokenRef).toBe("secure:deploy-newapi/access-token");
    expect(() => decodeSecretRef(state.server.accessTokenRef)).not.toThrow();
    for (const key of state.keys) {
      expect(isSecureRef(key.secretRef)).toBe(true);
      expect(() => decodeSecretRef(key.secretRef)).not.toThrow();
    }
  });

  it("rejects non-canonical refs as invalid_ref without throwing other kinds", () => {
    const bad = [
      "deploy-newapi/access-token", // 缺前缀
      "secure:unknown/x", // namespace 越界
      "secure:deploy-newapi", // 缺 id 段
      "secure:deploy-newapi/a/b", // id 多段
      "secure:/access-token", // 空 namespace
      "secure:deploy-newapi/", // 空 id
    ];
    for (const ref of bad) {
      try {
        decodeSecretRef(ref);
        throw new Error(`expected invalid_ref for ${ref}`);
      } catch (error) {
        expect(error).toBeInstanceOf(CredentialStoreError);
        expect((error as CredentialStoreError).kind).toBe("invalid_ref");
      }
    }
  });
});

describe("credentialStore store (AC: secretRef has no plaintext, G5)", () => {
  it("stores Access Token and returns secure:deploy-newapi/access-token without plaintext", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("deploy-newapi", "access-token", ACCESS_TOKEN);

    expect(ref).toBe("secure:deploy-newapi/access-token");
    expect(ref).not.toContain(ACCESS_TOKEN);
    // 明文不出现在 secretRef，但确实写入了底层。
    expect(backend.entries.get("deploy-newapi/access-token")).toBe(ACCESS_TOKEN);
  });

  it("stores a full Key under secure:key/<tokenId> for KeySnapshot.secretRef backfill (G5)", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("key", "tok_99", SK);
    expect(ref).toBe("secure:key/tok_99");
    expect(ref).not.toContain(SK);
  });

  it("overwrites on repeat store of same (namespace,id) — rotation semantics", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("deploy-newapi", "access-token", "old-token");
    await store.store("deploy-newapi", "access-token", "new-token");
    await expect(store.resolve(ref)).resolves.toBe("new-token");
  });

  it("rejects store into an uncontrolled namespace as invalid_ref before touching backend", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    await expect(store.store("rogue" as SecretNamespace, "x", "p")).rejects.toMatchObject({
      kind: "invalid_ref",
    });
    expect(backend.calls).not.toContain("store");
  });
});

describe("credentialStore resolve (AC: boundary-only, not_found vs unavailable, passthrough)", () => {
  it("resolves a stored ref back to its plaintext at the call boundary", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("key", "tok_1", SK);
    await expect(store.resolve(ref)).resolves.toBe(SK);
  });

  it("is signature-compatible with configAdapters SecretResolver (no adapter layer)", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    await store.store("key", "codex-fast-01", SK);

    // 直接把 store.resolve 当作 SecretResolver 传给真实的 applyClaudeConfig。
    const resolver: SecretResolver = store.resolve;
    const paths = resolveHomeConfigPaths({
      platform: "darwin",
      homeDir: "/Users/ada",
      now: new Date("2026-06-05T00:00:00.000Z"),
    });
    const key = findKey("key_codex_fast_01");
    // 让该 key 的 secretRef 指向我们已 store 的条目。
    const plan = buildClientApplyPlan({
      client: "claude",
      key: { ...key, secretRef: "secure:key/codex-fast-01" },
      state: createMockDeployNewApiState(),
      paths,
    });
    const fs = new MemoryFileSystem();
    const result = await applyClaudeConfig({ plan, resolveSecret: resolver }, fs);

    // 写进 settings 的明文确实被解析注入，但结果对象 / 任何返回里不含明文。
    const merged = JSON.parse(fs.get(paths.claude.configPath)) as { env: Record<string, string> };
    expect(merged.env.ANTHROPIC_AUTH_TOKEN).toBe(SK);
    expect(JSON.stringify(result)).not.toContain(SK);
  });

  it("passes through non-secure strings verbatim WITHOUT touching the backend (preserves existing behavior)", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);

    await expect(store.resolve("sk-plain-inline-value")).resolves.toBe("sk-plain-inline-value");
    await expect(store.resolve("plain-token")).resolves.toBe("plain-token");
    expect(backend.calls).not.toContain("resolve");
  });

  it("fails invalid_ref on non-canonical secure refs without touching the backend", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);

    await expect(store.resolve("secure:unknown/x")).rejects.toMatchObject({ kind: "invalid_ref" });
    await expect(store.resolve("secure:deploy-newapi")).rejects.toMatchObject({ kind: "invalid_ref" });
    expect(backend.calls).not.toContain("resolve");
  });

  it("distinguishes not_found (deleted/never-written) from unavailable", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    await expect(store.resolve("secure:key/never-written")).rejects.toMatchObject({ kind: "not_found" });
  });

  it("fails unavailable when storage is down and NEVER falls back to plaintext", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    backend.fault = "unavailable_locked";

    const error = await captureRejection(store.resolve("secure:key/tok_1"));
    expect(error).toBeInstanceOf(CredentialStoreError);
    expect(error.kind).toBe("unavailable");
    expect(error.reason).toBe("locked");
    expect(error.recoverable).toBe(true);
    // resolve 抛错而非返回任何明文兜底——没有 string 结果泄出。
    expect(typeof (error as unknown)).toBe("object");
  });

  it("store under unavailable also fails and never persists plaintext to a fallback", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    backend.fault = "unavailable_platform";

    await expect(store.store("deploy-newapi", "access-token", ACCESS_TOKEN)).rejects.toMatchObject({
      kind: "unavailable",
      reason: "platform",
      recoverable: false,
    });
    // 没有任何条目被写入（绝不落明文兜底）。
    expect(backend.entries.size).toBe(0);
  });

  it("surfaces denied distinctly from unavailable", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    backend.fault = "denied";
    await expect(store.resolve("secure:key/tok_1")).rejects.toMatchObject({ kind: "denied" });
  });
});

describe("credentialStore remove / exists (AC: idempotent, exists false after remove)", () => {
  it("remove clears the entry; resolve afterwards is not_found", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("key", "tok_x", SK);
    await store.remove(ref);
    await expect(store.resolve(ref)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("remove is idempotent on a non-existent entry (no not_found thrown)", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    await expect(store.remove("secure:key/ghost")).resolves.toBeUndefined();
  });

  it("exists returns true then false across remove, never returning plaintext", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const ref = await store.store("key", "tok_y", SK);
    await expect(store.exists(ref)).resolves.toBe(true);
    await store.remove(ref);
    await expect(store.exists(ref)).resolves.toBe(false);
  });

  it("remove/exists reject invalid_ref without touching backend", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    await expect(store.remove("nope")).rejects.toMatchObject({ kind: "invalid_ref" });
    await expect(store.exists("secure:unknown/x")).rejects.toMatchObject({ kind: "invalid_ref" });
    expect(backend.calls).toEqual([]);
  });
});

describe("credentialStore probe (AC: availability conclusion + no credential content)", () => {
  it("reports available with platform when storage is healthy", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    const result = await store.probe();
    expect(result.available).toBe(true);
    expect(typeof result.platform).toBe("string");
    expect(JSON.stringify(result)).not.toContain(SK);
  });

  it("reports unavailable with reason/recoverable subdivision (no message-string UI branching)", async () => {
    const backend = new MemorySecretBackend();
    const store = createCredentialStore(backend);
    backend.fault = "unavailable_locked";
    const locked = await store.probe();
    expect(locked.available).toBe(false);
    expect(locked.reason).toBe("locked");
    expect(locked.recoverable).toBe(true);

    backend.fault = "unavailable_platform";
    const platform = await store.probe();
    expect(platform.available).toBe(false);
    expect(platform.reason).toBe("platform");
    expect(platform.recoverable).toBe(false);
  });
});

describe("credentialStore redaction + error normalization (AC: masked, dual-end contract shape)", () => {
  it("redacts bearer/sk/authorization in error messages", () => {
    const fromSk = new CredentialStoreError("unknown", `leaked ${SK} here`);
    expect(fromSk.message).not.toContain(SK);
    expect(fromSk.message).toContain("sk-[redacted]");

    const fromBearer = new CredentialStoreError("unknown", "authorization: Bearer abc.DEF-123");
    expect(fromBearer.message).toContain("Bearer [redacted]");
    expect(fromBearer.message).not.toContain("abc.DEF-123");
  });

  it("normalizes a Rust-style error payload (kind+message+reason+recoverable) and redacts it", () => {
    // 模拟 Rust command reject 回来的双端契约形态。
    const payload = {
      kind: "unavailable",
      message: `backend says ${SK}`,
      reason: "locked",
      recoverable: true,
    };
    const error = normalizeSecretError(payload);
    expect(error).toBeInstanceOf(CredentialStoreError);
    expect(error.kind).toBe("unavailable");
    expect(error.reason).toBe("locked");
    expect(error.recoverable).toBe(true);
    expect(error.message).not.toContain(SK);
    expect(error.message).toContain("sk-[redacted]");
  });

  it("maps unrecognized payload kinds and arbitrary throwables to unknown", () => {
    expect(normalizeSecretError({ kind: "weird-kind", message: "x" }).kind).toBe("unknown");
    expect(normalizeSecretError(new Error("boom")).kind).toBe("unknown");
    expect(normalizeSecretError("string failure").kind).toBe("unknown");
  });

  it("never lets plaintext escape through a thrown error during resolve", async () => {
    // 后端抛一个携带明文样式串的错误；归一后消息必须已脱敏。
    const leaking: CredentialStoreBackend = {
      store: async () => "secure:key/x",
      resolve: async () => {
        throw { kind: "unknown", message: `oops ${SK} ${ACCESS_TOKEN}` };
      },
      remove: async () => {},
      exists: async () => false,
      probe: async () => ({ available: true, platform: "test" }),
    };
    const store = createCredentialStore(leaking);
    const error = await captureRejection(store.resolve("secure:key/x"));
    expect(error.message).toContain("sk-[redacted]");
    expect(error.message).not.toContain(SK);
  });
});

// ---- helpers (mirror configAdapters.test.ts conventions) ----

class MemoryFileSystem implements FileSystemAdapter {
  readonly files = new Map<string, string>();

  readText(path: string): string | null {
    return this.files.get(path) ?? null;
  }

  writeText(path: string, contents: string): void {
    this.files.set(path, contents);
  }

  get(path: string): string {
    const contents = this.files.get(path);
    if (contents === undefined) throw new Error(`Missing file: ${path}`);
    return contents;
  }
}

const findKey = (id: string): KeySnapshot => {
  const key = createMockDeployNewApiState().keys.find((item) => item.id === id);
  if (!key) throw new Error(`Missing mock key ${id}`);
  return key;
};

/**
 * 等待一个**预期 reject** 的调用，返回其抛出的 CredentialStoreError。
 * 接受 SecretResolver 的 `string | Promise<string>` 返回（Promise.resolve 收窄为 Promise）；
 * 若意外未 reject（如返回了明文兜底）则显式失败——守住「不可用绝不落明文」契约。
 */
const captureRejection = async (
  result: string | Promise<string>,
): Promise<CredentialStoreError> => {
  try {
    const value = await Promise.resolve(result);
    throw new Error(`Expected a rejection but resolved with: ${value}`);
  } catch (error) {
    if (error instanceof CredentialStoreError) return error;
    throw error;
  }
};

// 防御性：确保我们没有意外触达真实 Tauri invoke（注入后端时不应 import @tauri-apps/api/core）。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));
