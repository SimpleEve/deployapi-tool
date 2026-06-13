import { describe, expect, it, vi } from "vitest";
import {
  buildRelayPayload,
  DeployNewApiClient,
  DeployNewApiClientError,
  type DeployNewApiFetch,
} from "../lib/deployNewApiClient";
import type { ServerProfile } from "../lib/models";

interface CapturedRequest {
  url: string;
  init: RequestInit;
  body: unknown;
  headers: Record<string, string>;
}

const server: ServerProfile = {
  id: "deploy",
  displayName: "deploy-newapi",
  baseUrl: "https://direct.deploy-api.com/",
  userId: "user_1",
  accessTokenRef: "secure:deploy/access-token",
};

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: {
      "content-type": "application/json",
      ...init.headers,
    },
  });

const createFetch = (responses: Response[] | ((request: CapturedRequest) => Response | Promise<Response>)) => {
  const captured: CapturedRequest[] = [];
  const queue = Array.isArray(responses) ? [...responses] : undefined;
  const resolver = typeof responses === "function" ? responses : undefined;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const request: CapturedRequest = {
      url: String(input),
      init: init ?? {},
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers,
    };
    captured.push(request);

    if (queue) {
      const response = queue.shift();
      if (!response) throw new Error("Unexpected fetch call.");
      return response;
    }

    if (!resolver) throw new Error("Missing fetch resolver.");
    return resolver(request);
  }) as unknown as DeployNewApiFetch;

  return { captured, fetchMock };
};

const createClient = (fetchImpl: DeployNewApiFetch) =>
  new DeployNewApiClient({
    server,
    accessToken: "admin-access-token",
    fetch: fetchImpl,
    timeoutMs: 1_000,
  });

describe("DeployNewApiClient", () => {
  it("calls deploy-newapi management endpoints with profile auth headers", async () => {
    const { captured, fetchMock } = createFetch([
      jsonResponse({ id: "self" }),
      jsonResponse({ data: ["claude-prod"] }),
      jsonResponse({ data: [{ id: 12 }] }),
      jsonResponse({ used: 100 }),
      jsonResponse({ key: "sk-token-value" }),
    ]);
    const client = createClient(fetchMock);

    await client.getSelf();
    await client.listGroups();
    await client.listTokens();
    await client.getTokenUsage();
    await client.getTokenKey(12);

    expect(captured.map((request) => request.url)).toEqual([
      "https://direct.deploy-api.com/api/user/self",
      "https://direct.deploy-api.com/api/user/self/groups",
      "https://direct.deploy-api.com/api/token/",
      "https://direct.deploy-api.com/api/usage/token/",
      "https://direct.deploy-api.com/api/token/12/key",
    ]);
    expect(captured[4].init.method).toBe("POST");
    expect(captured.every((request) => request.headers.authorization === "Bearer admin-access-token")).toBe(true);
    expect(captured.every((request) => request.headers["New-Api-User"] === "user_1")).toBe(true);
    expect(captured.every((request) => request.headers["content-type"] === "application/json")).toBe(true);
  });

  it("passes the self/groups map through unchanged (transport does not normalize — change 004 TODO-C1)", async () => {
    // 传输层只透传后端原始 group map（归一化在组合器侧 normalizeGroups）。
    const groupMap = {
      success: true,
      data: {
        vip: { ratio: 1.5, desc: "VIP" },
        auto: { ratio: "自动", desc: "自动选组" },
      },
    };
    const { captured, fetchMock } = createFetch([jsonResponse(groupMap)]);
    const client = createClient(fetchMock);

    const body = await client.listGroups<typeof groupMap>();

    expect(captured[0].url).toBe("https://direct.deploy-api.com/api/user/self/groups");
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
    // 原样透传、不改形（auto 组的字符串 "自动" 不在传输层被改写）。
    expect(body).toEqual(groupMap);
  });

  it("normalizes stored Authorization/Bearer token text before building the header", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ id: "self" })]);
    const client = new DeployNewApiClient({
      server,
      accessToken: "  Authorization: Bearer admin-access-token  ",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await client.getSelf();

    expect(captured[0].headers.authorization).toBe("Bearer admin-access-token");
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
  });

  it("updates only token group while preserving original token fields", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ success: true })]);
    const client = createClient(fetchMock);
    const originalTokenFields = {
      id: 88,
      name: "codex-fast",
      remain_quota: 123,
      unlimited_quota: false,
      models: "gpt-4.1-mini",
      group: "old-group",
      created_time: 1700000000,
    };

    await client.updateTokenGroup(88, "research", originalTokenFields);

    expect(captured[0]).toMatchObject({
      url: "https://direct.deploy-api.com/api/token/",
      init: {
        method: "PUT",
      },
    });
    expect(captured[0].body).toEqual({
      ...originalTokenFields,
      group: "research",
    });
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
  });

  it("builds configurable relay test payloads without hard-coding a provider", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ content: [] })]);
    const client = createClient(fetchMock);

    const result = await client.testGroupConnectivity("sk-claude-key", "claude-prod", "claude-3-5-haiku-latest", {
      route: "/v1/messages",
      prompt: "ping",
      headers: {
        "x-test-run": "1",
      },
    });

    // dim2 可分类结果（change 005 · 替代旧恒 {ok:true}）。
    expect(result).toMatchObject({
      connected: true,
      route: "/v1/messages",
      model: "claude-3-5-haiku-latest",
      group: "claude-prod",
      status: 200,
    });
    expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/messages");
    expect(captured[0].headers.authorization).toBe("Bearer sk-claude-key");
    expect(captured[0].headers["x-test-run"]).toBe("1");
    expect(captured[0].headers["New-Api-User"]).toBeUndefined();
    expect(captured[0].body).toEqual({
      model: "claude-3-5-haiku-latest",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
      stream: false,
    });
  });

  it("allows custom relay routes and payloads for provider-specific smoke tests", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ ok: true })]);
    const client = createClient(fetchMock);

    const result = await client.testGroupConnectivity("sk-custom-key", "research", "custom-model", {
      route: "/v1/chat/completions",
      payload: {
        model: "custom-model",
        messages: [{ role: "user", content: "hello" }],
        temperature: 0,
      },
    });

    expect(result.connected).toBe(true);
    expect(result.route).toBe("/v1/chat/completions");
    expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/chat/completions");
    expect(captured[0].headers["New-Api-User"]).toBeUndefined();
    expect(captured[0].body).toEqual({
      model: "custom-model",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0,
    });
  });

  it.each([
    [401, "bad bearer", "auth"],
    [403, "forbidden", "permission"],
    [429, "quota exceeded", "quota"],
    [504, "upstream timeout", "timeout"],
    [400, "model does not exist", "model_unavailable"],
    [500, "database down", "server"],
    [418, "unexpected", "unknown"],
  ] as const)("classifies HTTP %s errors as %s", async (status, message, kind) => {
    const { fetchMock } = createFetch([
      jsonResponse(
        {
          error: `${message} for sk-sensitive-token`,
        },
        {
          status,
          statusText: message,
        },
      ),
    ]);
    const client = createClient(fetchMock);

    let thrown: unknown;
    try {
      await client.getSelf();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(DeployNewApiClientError);
    expect(thrown).toMatchObject({
      kind,
      status,
    });
    expect(JSON.stringify((thrown as DeployNewApiClientError).details)).not.toContain("sk-sensitive-token");
  });

  it("classifies aborts as timeout and fetch failures as network errors", async () => {
    const timeoutClient = createClient(
      vi.fn(async () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      }) as unknown as DeployNewApiFetch,
    );
    const networkClient = createClient(
      vi.fn(async () => {
        throw new TypeError("failed to fetch Authorization: Bearer sk-sensitive-network");
      }) as unknown as DeployNewApiFetch,
    );

    await expect(timeoutClient.getSelf()).rejects.toMatchObject({ kind: "timeout" });
    await expect(networkClient.getSelf()).rejects.toMatchObject({ kind: "network" });

    try {
      await networkClient.getSelf();
    } catch (error) {
      expect((error as Error).message).not.toContain("sk-sensitive-network");
      expect(JSON.stringify((error as DeployNewApiClientError).details)).not.toContain("sk-sensitive-network");
    }
  });

  it("does not call fetch when management access token material is missing", async () => {
    const fetchMock = vi.fn() as unknown as DeployNewApiFetch;
    const client = new DeployNewApiClient({
      server,
      fetch: fetchMock,
    });

    await expect(client.getSelf()).rejects.toMatchObject({ kind: "auth" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // S1 account-spend read primitives (change 001 TODO-S1 · review P1-1)
  it("reads /api/data/self with management auth headers and the window query (start/end timestamp)", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ data: [] })]);
    const client = createClient(fetchMock);

    await client.getDataSelf({ startTimestamp: 1_717_545_600, endTimestamp: 1_717_632_000 });

    expect(captured[0].url).toBe(
      "https://direct.deploy-api.com/api/data/self?start_timestamp=1717545600&end_timestamp=1717632000",
    );
    expect(captured[0].init.method ?? "GET").toBe("GET");
    expect(captured[0].headers.authorization).toBe("Bearer admin-access-token");
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
    expect(captured[0].headers["content-type"]).toBe("application/json");
  });

  it("reads /api/log/self/stat with management auth headers and the window query", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ data: { quota: 500_000 } })]);
    const client = createClient(fetchMock);

    await client.getLogStat({ startTimestamp: 1_717_545_600, endTimestamp: 1_717_632_000 });

    expect(captured[0].url).toBe(
      "https://direct.deploy-api.com/api/log/self/stat?start_timestamp=1717545600&end_timestamp=1717632000",
    );
    expect(captured[0].headers.authorization).toBe("Bearer admin-access-token");
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
  });

  it("attaches p/page_size query when listTokens is called with a page (snapshot pagination)", async () => {
    const { captured, fetchMock } = createFetch([jsonResponse({ data: [] })]);
    const client = createClient(fetchMock);

    await client.listTokens({ page: 2, pageSize: 50 });

    expect(captured[0].url).toBe("https://direct.deploy-api.com/api/token/?p=2&page_size=50");
    expect(captured[0].headers["New-Api-User"]).toBe("user_1");
  });

  it.each([
    ["getDataSelf", (c: DeployNewApiClient) => c.getDataSelf({ startTimestamp: 1, endTimestamp: 2 })],
    ["getLogStat", (c: DeployNewApiClient) => c.getLogStat({ startTimestamp: 1, endTimestamp: 2 })],
  ] as const)("does not call fetch for %s when the access token is missing", async (_name, call) => {
    const fetchMock = vi.fn() as unknown as DeployNewApiFetch;
    const client = new DeployNewApiClient({ server, fetch: fetchMock });

    await expect(call(client)).rejects.toMatchObject({ kind: "auth" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // newapi 业务 success 字段（HP-2 终局修复）
  // ---------------------------------------------------------------------------
  // newapi 业务错的真机响应形态：HTTP 200 + `{success:false, message:"..."}`（无 data）。
  // 客户端必须在 managementRequest 拿到 body 后检查 success 字段，否则上游 normalize 拿到无 data 的
  // body → 全 fallback → 假象 unlimited / group default，并且 self-check 也会被误判为通过。
  describe("managementRequest business success guard", () => {
    it("throws auth-classified error for HTTP 200 + {success:false, message:'Unauthorized, invalid access token'}", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: false, message: "Unauthorized, invalid access token" }),
      ]);
      const client = createClient(fetchMock);

      let thrown: unknown;
      try {
        await client.getSelf();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(DeployNewApiClientError);
      expect(thrown).toMatchObject({ kind: "auth", status: 200 });
      const details = (thrown as DeployNewApiClientError).details as {
        request?: {
          url?: string;
          method?: string;
          userId?: string;
          headers?: { authorization?: string; newApiUser?: string };
          token?: { normalizedLength?: number; inputHadBearerPrefix?: boolean };
        };
      };
      expect(details.request).toMatchObject({
        url: "https://direct.deploy-api.com/api/user/self",
        method: "GET",
        userId: "user_1",
        headers: { authorization: "Bearer [redacted]", newApiUser: "user_1" },
        token: { normalizedLength: "admin-access-token".length, inputHadBearerPrefix: false },
      });
      expect(JSON.stringify(details)).not.toContain("admin-access-token");
      // message 已经经 redactSecret 脱敏（不含 Bearer / sk-* 等）。
      expect((thrown as DeployNewApiClientError).message).toContain("Unauthorized");
    });

    it("throws permission-classified error for HTTP 200 + {success:false, message:'permission denied'}", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: false, message: "permission denied" }),
      ]);
      const client = createClient(fetchMock);

      await expect(client.getSelf()).rejects.toMatchObject({ kind: "permission", status: 200 });
    });

    it("throws quota-classified error for HTTP 200 + {success:false, message:'quota exhausted'}", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: false, message: "quota exhausted" }),
      ]);
      const client = createClient(fetchMock);

      await expect(client.getSelf()).rejects.toMatchObject({ kind: "quota", status: 200 });
    });

    it("throws unknown-classified error for HTTP 200 + {success:false} with an unrecognized message", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: false, message: "some unrecognized failure" }),
      ]);
      const client = createClient(fetchMock);

      await expect(client.getSelf()).rejects.toMatchObject({ kind: "unknown", status: 200 });
    });

    it("redacts bearer/sk-* tokens inside business failure messages", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({
          success: false,
          message: "Unauthorized for Authorization: Bearer sk-leaked-business-token-xxxx",
        }),
      ]);
      const client = createClient(fetchMock);

      let thrown: unknown;
      try {
        await client.getSelf();
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(DeployNewApiClientError);
      const err = thrown as DeployNewApiClientError;
      const serialized = JSON.stringify({ message: err.message, details: err.details });
      expect(serialized).not.toContain("sk-leaked-business-token-xxxx");
    });

    it("returns body unchanged for HTTP 200 + {success:true, data:{...}}", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: true, data: { quota: 500_000, group: "vip" } }),
      ]);
      const client = createClient(fetchMock);

      const body = await client.getSelf<{ success: true; data: { quota: number; group: string } }>();
      expect(body).toEqual({ success: true, data: { quota: 500_000, group: "vip" } });
    });

    it("returns body unchanged when body has no `success` field (non-newapi shape)", async () => {
      const { fetchMock } = createFetch([jsonResponse({ data: { quota: 1 } })]);
      const client = createClient(fetchMock);

      const body = await client.getSelf<{ data: { quota: number } }>();
      expect(body).toEqual({ data: { quota: 1 } });
    });

    it("returns body unchanged when body is a non-object (string fallback)", async () => {
      // parseResponseBody fallback path: body is not JSON → returns redacted string.
      const fetchMock = vi.fn(async () =>
        new Response("plain-text-not-json", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
      ) as unknown as DeployNewApiFetch;
      const client = createClient(fetchMock);

      const body = await client.getSelf<string>();
      expect(body).toBe("plain-text-not-json");
    });
  });

  // ---------------------------------------------------------------------------
  // resolveProbeKey — getTokenKey 现取（change 005-real-dual-probe · TODO-S4 / AC-8）
  // 迁移自旧 ":162-192 resolves tokenId before relay" 用例的「getTokenKey reveal」断言部分；
  // relay 委托部分已删除（dim1 不再打 relay）。
  // ---------------------------------------------------------------------------
  describe("resolveProbeKey (getTokenKey 现取)", () => {
    it("reveals the full key via POST /api/token/:id/key with management auth", async () => {
      const { captured, fetchMock } = createFetch([
        jsonResponse({ success: true, message: "ok", data: { key: "sk-live-token" } }),
      ]);
      const client = createClient(fetchMock);

      const keyValue = await client.resolveProbeKey("token_123");

      expect(keyValue).toBe("sk-live-token");
      expect(captured[0].url).toBe("https://direct.deploy-api.com/api/token/token_123/key");
      expect(captured[0].init.method).toBe("POST");
      // 管理鉴权：Bearer access token + New-Api-User（与 dim1/dim2 的 API Key 鉴权区分）。
      expect(captured[0].headers.authorization).toBe("Bearer admin-access-token");
      expect(captured[0].headers["New-Api-User"]).toBe("user_1");
    });

    it("extractKey tolerates token/api_key alternative keys (bare body)", async () => {
      const { fetchMock: tokenFetch } = createFetch([jsonResponse({ token: "sk-from-token-field" })]);
      const tokenClient = createClient(tokenFetch);
      expect(await tokenClient.resolveProbeKey(7)).toBe("sk-from-token-field");

      const { fetchMock: apiKeyFetch } = createFetch([jsonResponse({ api_key: "sk-from-api-key-field" })]);
      const apiKeyClient = createClient(apiKeyFetch);
      expect(await apiKeyClient.resolveProbeKey(8)).toBe("sk-from-api-key-field");
    });

    it("throws an unknown-classified error when the key response has no usable key", async () => {
      const { fetchMock } = createFetch([jsonResponse({ success: true, data: {} })]);
      const client = createClient(fetchMock);

      let thrown: unknown;
      try {
        await client.resolveProbeKey("token_no_key");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DeployNewApiClientError);
      expect(thrown).toMatchObject({ kind: "unknown" });
    });
  });

  // ---------------------------------------------------------------------------
  // dim1 — testKeyValidity 真 GET /v1/models（change 005 · TODO-S1 / AC-1·AC-2·AC-6·AC-7）
  // 入参为被测 key 的值（string），不再 resolve tokenId、不再打 relay。
  // ---------------------------------------------------------------------------
  describe("testKeyValidity (dim1 /v1/models)", () => {
    it("GETs /v1/models with the key value as Bearer, no management header, parses available models", async () => {
      const { captured, fetchMock } = createFetch([
        jsonResponse({ object: "list", data: [{ id: "gpt-4.1-mini" }, { id: "gpt-4o" }] }),
      ]);
      const client = createClient(fetchMock);

      const result = await client.testKeyValidity("sk-live-token");

      expect(result).toMatchObject({
        valid: true,
        availableModels: ["gpt-4.1-mini", "gpt-4o"],
        status: 200,
      });
      expect(typeof result.latencyMs).toBe("number");
      expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/models");
      expect(captured[0].init.method).toBe("GET");
      expect(captured[0].headers.authorization).toBe("Bearer sk-live-token");
      // dim1 = API Key 鉴权路径：绝不带管理头（AC-7）。
      expect(captured[0].headers["New-Api-User"]).toBeUndefined();
    });

    it("does not hit any relay route (no /v1/chat/completions or /v1/responses)", async () => {
      const { captured, fetchMock } = createFetch([jsonResponse({ object: "list", data: [] })]);
      const client = createClient(fetchMock);

      await client.testKeyValidity("sk-live-token");

      expect(captured).toHaveLength(1);
      expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/models");
      expect(captured.some((r) => r.url.includes("/v1/chat/completions"))).toBe(false);
      expect(captured.some((r) => r.url.includes("/v1/responses"))).toBe(false);
    });

    it.each([
      [401, "unauthorized", "auth"],
      [403, "forbidden", "permission"],
    ] as const)("classifies HTTP %s as valid:false + errorKind %s", async (status, statusText, errorKind) => {
      const { fetchMock } = createFetch([jsonResponse({ error: statusText }, { status, statusText })]);
      const client = createClient(fetchMock);

      const result = await client.testKeyValidity("sk-live-token");

      expect(result).toMatchObject({ valid: false, errorKind, status });
      expect(result.availableModels).toEqual([]);
    });

    it("maps abort to timeout and fetch failure to network (valid:false, not falsely invalid)", async () => {
      const timeoutClient = createClient(
        vi.fn(async () => {
          throw new DOMException("The operation was aborted.", "AbortError");
        }) as unknown as DeployNewApiFetch,
      );
      const networkClient = createClient(
        vi.fn(async () => {
          throw new TypeError("failed to fetch");
        }) as unknown as DeployNewApiFetch,
      );

      await expect(timeoutClient.testKeyValidity("sk-live-token")).resolves.toMatchObject({
        valid: false,
        errorKind: "timeout",
        availableModels: [],
      });
      await expect(networkClient.testKeyValidity("sk-live-token")).resolves.toMatchObject({
        valid: false,
        errorKind: "network",
        availableModels: [],
      });
    });

    it("tolerates missing/non-array/id-less data without failing validity", async () => {
      const cases: unknown[] = [
        { object: "list" }, // no data
        { object: "list", data: "nope" }, // non-array
        { object: "list", data: [{ name: "no-id" }, { id: 12 }] }, // id-less / non-string id
      ];
      for (const body of cases) {
        const { fetchMock } = createFetch([jsonResponse(body)]);
        const client = createClient(fetchMock);
        const result = await client.testKeyValidity("sk-live-token");
        expect(result.valid).toBe(true);
        expect(result.availableModels).toEqual([]);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // dim2 — testGroupConnectivity 可分类连通（change 005 · TODO-S2 / AC-3~AC-7）
  // ---------------------------------------------------------------------------
  describe("testGroupConnectivity (dim2 /v1/chat/completions)", () => {
    it("defaults to /v1/chat/completions with temperature:0 minimal body, no management header", async () => {
      const { captured, fetchMock } = createFetch([jsonResponse({ choices: [{ message: { content: "" } }] })]);
      const client = createClient(fetchMock);

      const result = await client.testGroupConnectivity("sk-probe-key", "vip", "gpt-4.1-mini");

      expect(result).toMatchObject({
        connected: true,
        status: 200,
        model: "gpt-4.1-mini",
        route: "/v1/chat/completions",
        group: "vip",
      });
      expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/chat/completions");
      expect(captured[0].headers.authorization).toBe("Bearer sk-probe-key");
      expect(captured[0].headers["New-Api-User"]).toBeUndefined();
      expect(captured[0].body).toEqual({
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
        temperature: 0,
      });
    });

    it("treats HTTP 200 + {success:false} business-failure body as connected:false + classified kind", async () => {
      const { fetchMock } = createFetch([
        jsonResponse({ success: false, message: "insufficient quota for this request" }),
      ]);
      const client = createClient(fetchMock);

      const result = await client.testGroupConnectivity("sk-probe-key", "vip", "gpt-4.1-mini");

      expect(result).toMatchObject({ connected: false, errorKind: "quota", status: 200 });
    });

    it("classifies business-failure {success:false, message:'unauthorized'} as auth", async () => {
      const { fetchMock } = createFetch([jsonResponse({ success: false, message: "unauthorized" })]);
      const client = createClient(fetchMock);

      const result = await client.testGroupConnectivity("sk-probe-key", "vip", "gpt-4.1-mini");
      expect(result).toMatchObject({ connected: false, errorKind: "auth" });
    });

    it.each([
      [500, "database down", "server"],
      [504, "upstream timeout", "timeout"],
      [400, "model gpt-x does not exist", "model_unavailable"],
      [429, "quota exceeded", "quota"],
    ] as const)("maps HTTP %s transport failure to connected:false + %s", async (status, statusText, errorKind) => {
      const { fetchMock } = createFetch([jsonResponse({ error: statusText }, { status, statusText })]);
      const client = createClient(fetchMock);

      const result = await client.testGroupConnectivity("sk-probe-key", "vip", "gpt-4.1-mini");
      expect(result).toMatchObject({ connected: false, errorKind, status });
    });

    it("maps abort to timeout and fetch failure to network (status 0)", async () => {
      const timeoutClient = createClient(
        vi.fn(async () => {
          throw new DOMException("The operation was aborted.", "AbortError");
        }) as unknown as DeployNewApiFetch,
      );
      const networkClient = createClient(
        vi.fn(async () => {
          throw new TypeError("failed to fetch");
        }) as unknown as DeployNewApiFetch,
      );

      await expect(
        timeoutClient.testGroupConnectivity("sk-probe-key", "vip", "m"),
      ).resolves.toMatchObject({ connected: false, errorKind: "timeout", status: 0 });
      await expect(
        networkClient.testGroupConnectivity("sk-probe-key", "vip", "m"),
      ).resolves.toMatchObject({ connected: false, errorKind: "network", status: 0 });
    });

    it("honors options.route / options.timeoutMs injection", async () => {
      const { captured, fetchMock } = createFetch([jsonResponse({ ok: true })]);
      const client = createClient(fetchMock);

      const result = await client.testGroupConnectivity("sk-probe-key", "vip", "m", {
        route: "/v1/responses",
        timeoutMs: 50,
      });

      expect(result.route).toBe("/v1/responses");
      expect(captured[0].url).toBe("https://direct.deploy-api.com/v1/responses");
    });
  });

  // ---------------------------------------------------------------------------
  // getPricing — GET /api/pricing 透传顶层载荷（change 006-pricing-read · TODO-C1 / AC-8）
  // 走**新增独立 it 块**：既有 `:80-98` 精确 URL 顺序数组断言（4 URL）不改，getPricing 不进那个数组。
  // ---------------------------------------------------------------------------
  describe("getPricing (/api/pricing 顶层载荷透传)", () => {
    it("GETs /api/pricing with management auth headers and passes the top-level payload through unchanged", async () => {
      // pricing 响应是标准 {success} 包装下的**顶层平级键**（data/vendors/group_ratio 非 data 内套）。
      const pricingBody = {
        success: true,
        data: [{ model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"], vendor_id: 1 }],
        vendors: [{ id: 1, name: "OpenAI" }],
        group_ratio: { vip: 1.5 },
      };
      const { captured, fetchMock } = createFetch([jsonResponse(pricingBody)]);
      const client = createClient(fetchMock);

      const body = await client.getPricing<typeof pricingBody>();

      // 命中 /api/pricing（管理鉴权头）。
      expect(captured[0].url).toBe("https://direct.deploy-api.com/api/pricing");
      expect(captured[0].init.method ?? "GET").toBe("GET");
      expect(captured[0].headers.authorization).toBe("Bearer admin-access-token");
      expect(captured[0].headers["New-Api-User"]).toBe("user_1");
      // 传输层原样透传顶层载荷、不改形（归一化在组合器侧 normalizePricing）。
      expect(body).toEqual(pricingBody);
    });

    it("does not call fetch when the management access token is missing", async () => {
      const fetchMock = vi.fn() as unknown as DeployNewApiFetch;
      const client = new DeployNewApiClient({ server, fetch: fetchMock });

      await expect(client.getPricing()).rejects.toMatchObject({ kind: "auth" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // buildRelayPayload — temperature:0 仅在 /v1/chat/completions（change 005 · TODO-S3 / AC-4）
  // ---------------------------------------------------------------------------
  describe("buildRelayPayload", () => {
    it("includes temperature:0 for /v1/chat/completions minimal body", () => {
      expect(buildRelayPayload("/v1/chat/completions", "gpt-4.1-mini", "ping")).toEqual({
        model: "gpt-4.1-mini",
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
        stream: false,
        temperature: 0,
      });
    });

    it("does not add temperature:0 to /v1/messages or /v1/responses branches", () => {
      expect(buildRelayPayload("/v1/messages", "claude-3-5-haiku-latest", "ping")).not.toHaveProperty(
        "temperature",
      );
      expect(buildRelayPayload("/v1/responses", "gpt-4.1-mini", "ping")).not.toHaveProperty("temperature");
    });
  });
});
