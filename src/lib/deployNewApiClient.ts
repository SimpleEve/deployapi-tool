import type { ServerProfile } from "./models";
import {
  bearerAuthorizationHeader,
  describeAccessTokenInput,
  type AccessTokenDiagnostics,
} from "./accessToken";

export type DeployNewApiErrorKind =
  | "network"
  | "auth"
  | "permission"
  | "quota"
  | "timeout"
  | "model_unavailable"
  | "server"
  | "unknown";

export type DeployNewApiFetch = typeof fetch;

export interface DeployNewApiClientConfig {
  server: Pick<ServerProfile, "baseUrl" | "userId" | "accessTokenRef">;
  /**
   * Runtime-only token material. Keep it outside DeployToolState; tests and
   * secret providers may inject it when calling the real API boundary.
   */
  accessToken?: string;
  fetch?: DeployNewApiFetch;
  timeoutMs?: number;
}

interface DeployNewApiRequestDiagnostics {
  url: string;
  path: string;
  method: string;
  management: boolean;
  userId: string;
  headers: {
    authorization: "Bearer [redacted]" | "[missing]" | "[present non-bearer]";
    newApiUser?: string;
    contentType?: string;
  };
  token: AccessTokenDiagnostics;
}

interface DeployNewApiErrorDetails {
  response?: unknown;
  cause?: unknown;
  request: DeployNewApiRequestDiagnostics;
}

/**
 * 账户消耗读取的时间窗口（Unix 秒）。窗口字段名/单位以 spec §12 + 实测为准（change §9），
 * 当前采用 new-api 源约定的秒级 `start_timestamp`/`end_timestamp`。
 */
export interface TimeWindowSeconds {
  startTimestamp: number;
  endTimestamp: number;
}

export interface RelayTestOptions {
  /**
   * relay 路由。dim2 连通探测 default = `/v1/chat/completions`（见 testGroupConnectivity）；
   * 联合类型成员顺序仅为可读性枚举，**不**决定 default（首项 `/v1/messages` 非 default）。
   */
  route?: "/v1/messages" | "/v1/chat/completions" | "/v1/responses" | `/${string}`;
  timeoutMs?: number;
  headers?: Record<string, string>;
  payload?: Record<string, unknown>;
  prompt?: string;
}

/**
 * dim1（`/v1/models` 探针有效性原语）结果（change 005-real-dual-probe · TODO-G1）。
 * 失败时携带分类 `errorKind`（8-kind 之一）供 group-monitor 直接据 kind 归因，无需上层重新 parse 裸码。
 * `availableModels` 从响应 `data[].id` 解析（OpenAI ListModels 形态）；空/异常 → `[]` 且不致 `valid` 失败。
 * 探针有效性是**连通健康的真源之一**，归因（四态）属 group-monitor，本类型只产分类事实。
 */
export interface KeyValidityResult {
  valid: boolean;
  availableModels: string[];
  status?: number;
  errorKind?: DeployNewApiErrorKind;
  latencyMs: number;
}

/**
 * dim2（`/v1/chat/completions` relay 连通原语）可分类结果（change 005-real-dual-probe · TODO-G1）。
 * relay 路径也跑 `isBusinessFailureBody` 检查（HTTP 200 + `{success:false}` → 失败），
 * 失败经 `errorFromBusinessFailure`/`classifyResponse` 归 kind；替代旧恒 `{ok:true}`。
 * 本类型只产连通 + 分类 kind，「连通性健康」归因属 group-monitor。
 */
export interface RelayConnectivityResult {
  connected: boolean;
  errorKind?: DeployNewApiErrorKind;
  status: number;
  latencyMs: number;
  model: string;
  route: string;
  group?: string;
  response?: unknown;
}

export interface TokenKeyResponse {
  key?: string;
  token?: string;
  api_key?: string;
  [key: string]: unknown;
}

export type TokenRecord = Record<string, unknown> & {
  id?: string | number;
  group?: string;
};

/**
 * Token 列表分页入参（PRD §12 `?p=0&page_size=...`）。`page` 为 0-based 页号。
 * 页号/页大小契约属 impl-time 实测项（change §9），采用 new-api 源约定 `p`/`page_size`。
 */
export interface TokenPageParams {
  page: number;
  pageSize: number;
}

export class DeployNewApiClientError extends Error {
  readonly kind: DeployNewApiErrorKind;
  readonly status?: number;
  readonly details?: unknown;

  constructor(kind: DeployNewApiErrorKind, message: string, options: { status?: number; details?: unknown } = {}) {
    super(redactSecret(message));
    this.name = "DeployNewApiClientError";
    this.kind = kind;
    this.status = options.status;
    this.details =
      typeof options.details === "string" ? redactSecret(options.details) : sanitizeUnknown(options.details);
  }
}

export class DeployNewApiClient {
  private readonly baseUrl: string;
  private readonly userId: string;
  private readonly accessTokenRef: string;
  private readonly accessToken?: string;
  private readonly fetchImpl: DeployNewApiFetch;
  private readonly timeoutMs: number;

  constructor(config: DeployNewApiClientConfig) {
    this.baseUrl = config.server.baseUrl.replace(/\/+$/, "");
    this.userId = config.server.userId;
    this.accessTokenRef = config.server.accessTokenRef;
    this.accessToken = config.accessToken;
    this.fetchImpl = config.fetch ?? fetch.bind(globalThis);
    this.timeoutMs = config.timeoutMs ?? 10_000;
  }

  getSelf = async <T = unknown>(): Promise<T> => this.managementRequest<T>("/api/user/self");

  listGroups = async <T = unknown>(): Promise<T> => this.managementRequest<T>("/api/user/self/groups");

  /**
   * 读模型定价 + 供应商 + 组级倍率（change 006-pricing-read · TODO-C1；`GET /api/pricing`）。
   * 后端 `controller.GetPricing`（pricing.go:36-77）路由为 `TryUserAuth`（**可选鉴权**）——本工具一律走
   * `managementRequest`（带 Bearer access token + New-Api-User 管理头），后端据此注入 `id`/`group` 走**用户视角**
   * 过滤（`data` 按该用户 usable 组过滤、`group_ratio` 删非 usable 组）。纯只读、**不触发 relay、不消耗额度**。
   *
   * 响应为**顶层平级键**（非 data 内套）：`{success, data:Pricing[], vendors:PricingVendor[], group_ratio, ...}`
   * （实证 pricing.go:67-76）。本方法只透传后端原始 JSON，剥顶层键 / 容错 / 合并在组合器归一化层
   * （`normalizePricing` + `mergePricingIntoGroups`，见 deployNewApiSnapshot）。
   */
  getPricing = async <T = unknown>(): Promise<T> => this.managementRequest<T>("/api/pricing");

  /**
   * 读 token 列表（masked，分页；PRD §12 `GET /api/token/?p=0&page_size=...`，User 鉴权）。
   * 不传分页参数时打 `/api/token/`（保既有调用与 `deployNewApiClient.test.ts` 不破坏）；
   * 传 `page`/`pageSize` 时附 `p`/`page_size` 查询（翻页取全由组合器编排，见 deployNewApiSnapshot）。
   */
  listTokens = async <T = unknown>(page?: TokenPageParams): Promise<T> =>
    this.managementRequest<T>(
      page === undefined
        ? "/api/token/"
        : withQuery("/api/token/", { p: page.page, page_size: page.pageSize }),
    );

  getTokenKey = async <T extends TokenKeyResponse = TokenKeyResponse>(id: string | number): Promise<T> =>
    this.managementRequest<T>(`/api/token/${encodeURIComponent(String(id))}/key`, { method: "POST" });

  updateTokenGroup = async <T = unknown>(
    id: string | number,
    group: string,
    originalTokenFields: TokenRecord,
  ): Promise<T> =>
    this.managementRequest<T>("/api/token/", {
      method: "PUT",
      body: {
        ...originalTokenFields,
        id,
        group,
      },
    });

  getTokenUsage = async <T = unknown>(): Promise<T> => this.managementRequest<T>("/api/usage/token/");

  /**
   * 读账户消耗小时桶时序（spec §3.3 行为 5；PRD §12「今日消耗 + 按天时序」`GET /api/data/self`，User 鉴权）。
   * 按上层给定窗口（≤30 天，后端约束）取桶级原料，本方法只按入参窗口拉、不分段（跨更长区间由上层分段）。
   * 走 `managementRequest` → 自动获得 Bearer + New-Api-User 头注入 + 缺 token→auth 失败 + 8-kind 分类 + 脱敏。
   *
   * 窗口字段名/单位以 spec §12 + 实测为准（见 change §9）：采用 new-api 源约定 `start_timestamp`/`end_timestamp`，
   * **单位为 Unix 秒**。本方法只拼 query、返回后端原始 JSON，桶字段的容错读取在组合器归一化层。
   */
  getDataSelf = async <T = unknown>(window: TimeWindowSeconds): Promise<T> =>
    this.managementRequest<T>(
      withQuery("/api/data/self", {
        start_timestamp: window.startTimestamp,
        end_timestamp: window.endTimestamp,
      }),
    );

  /**
   * 读窗口内消耗 quota 合计（spec §3.3 行为 5；PRD §12「窗口消耗合计」`GET /api/log/self/stat`，User 鉴权；`data.quota`=窗口合计）。
   * 其 rpm/tpm 仅反映近 60s、不作时序，本方法只取窗口合计原料。走 `managementRequest`（同 `getDataSelf` 的鉴权/分类/脱敏）。
   * 窗口字段名/单位同 `getDataSelf`（`start_timestamp`/`end_timestamp`，Unix 秒；见 change §9）。
   */
  getLogStat = async <T = unknown>(window: TimeWindowSeconds): Promise<T> =>
    this.managementRequest<T>(
      withQuery("/api/log/self/stat", {
        start_timestamp: window.startTimestamp,
        end_timestamp: window.endTimestamp,
      }),
    );

  /**
   * 探针 key 解析原语（change 005-real-dual-probe · TODO-S4，getTokenKey 现取契约落点）。
   * 以既有 `getTokenKey(tokenId)`（`POST /api/token/:id/key`，**管理鉴权** Bearer+New-Api-User）
   * reveal 被测 token 的完整 key，`extractKey` 取串得明文值返回——供 app-state 在打双维探测前
   * **现取被测 token 的真实 key 值**（再喂 group-monitor → dim1/dim2 的 Bearer）。
   *
   * 后端 `controller.GetTokenKey`（token.go:80-95）以管理鉴权注入的 userId 按 token id 取
   * `token.GetFullKey()` → 读路径 masked key 也能经此现取真值（slice B 真有探测价值）。
   *
   * 明文**仅 transit**（getTokenKey 响应 → 返回给调用方 → relay 头）、用毕即弃、绝不落 state/日志/缓存
   * （沿用脱敏铁律）。本方法不缓存、不存。`unprobeable`（无 tokenId 可解析）的归因属 group-monitor。
   */
  resolveProbeKey = async (tokenId: string | number): Promise<string> =>
    this.extractKey(await this.getTokenKey(tokenId));

  /**
   * dim1 探针有效性原语（change 005-real-dual-probe · TODO-S1，spec §3.3 行为9）。
   * **入参为被测 key 的值（string）**（由调用方经 `resolveProbeKey` 现取后传入，本原语不解析 key）。
   * 以 `Authorization: Bearer <keyValue>`（**不带 `New-Api-User` 管理头**，`management:false`）免费 GET
   * `/v1/models`——HTTP 2xx → `{valid:true, availableModels(从 data[].id 解析), status, latencyMs}`；
   * 401/403/网络/超时 → `{valid:false, errorKind, status?, latencyMs}`（`rawRequest` 抛出的
   * `DeployNewApiClientError` 被外层 catch、`error.kind` 转 `errorKind`）。**不打 relay、不消耗额度**。
   * 本原语只产 key 有效性 + 可用模型，不做四态归因（属 group-monitor）。
   */
  testKeyValidity = async (
    keyValue: string,
    options: { timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<KeyValidityResult> => {
    const startedAt = Date.now();
    try {
      const response = await this.rawRequest("/v1/models", {
        method: "GET",
        token: keyValue,
        timeoutMs: options.timeoutMs,
        headers: { ...options.headers },
      });
      const body = await parseResponseBody(response);
      return {
        valid: true,
        availableModels: extractModelIds(body),
        status: response.status,
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      const classified = toClassifiedError(error);
      return {
        valid: false,
        availableModels: [],
        status: classified.status,
        errorKind: classified.kind,
        latencyMs: Date.now() - startedAt,
      };
    }
  };

  /**
   * dim2 连通原语（change 005-real-dual-probe · TODO-S2，spec §3.3 行为10）。
   * **入参 `apiKey` 为被测 key 的值（string）**（同 dim1，经 `resolveProbeKey` 现取后传入）。
   * 以 `Authorization: Bearer <apiKey>`（**不带管理头**）POST `/v1/chat/completions`（route default，
   * 可经 `options.route` 覆盖）最小体（`buildRelayPayload` 含 `temperature:0`）。
   *
   * 返回可分类结果（替代旧恒 `{ok:true}`）：
   *   - HTTP 2xx 且非 `{success:false}` 业务失败体 → `{connected:true, status, latencyMs, model, route, response}`；
   *   - HTTP 200 + `{success:false}` 业务失败体 → 经 `errorFromBusinessFailure` 归 kind →
   *     `{connected:false, errorKind, status, latencyMs, model, route, response}`；
   *   - HTTP 非 2xx / 超时 / 网络 → `rawRequest` 抛 `DeployNewApiClientError`，外层 catch →
   *     `{connected:false, errorKind:error.kind, status, latencyMs, model, route}`。
   * 本原语只产连通 + 分类 kind，「连通性健康」归因属 group-monitor。
   */
  testGroupConnectivity = async (
    apiKey: string,
    group: string | undefined,
    model: string,
    options: RelayTestOptions = {},
  ): Promise<RelayConnectivityResult> => {
    const route = options.route ?? "/v1/chat/completions";
    const startedAt = Date.now();
    try {
      const response = await this.rawRequest(route, {
        method: "POST",
        token: apiKey,
        timeoutMs: options.timeoutMs,
        headers: {
          ...options.headers,
        },
        body: options.payload ?? buildRelayPayload(route, model, options.prompt ?? "ping"),
      });
      const body = await parseResponseBody(response);
      const latencyMs = Date.now() - startedAt;

      // relay 路径也跑业务失败检查：HTTP 200 + `{success:false}` 视为失败（与 managementRequest 同款判定）。
      if (isBusinessFailureBody(body)) {
        const failure = errorFromBusinessFailure(
          body as Record<string, unknown>,
          response.status,
          this.requestDiagnostics(
            route,
            { method: "POST", token: apiKey },
            {
              "content-type": "application/json",
              authorization: bearerAuthorizationHeader(apiKey),
            },
          ),
        );
        return {
          connected: false,
          errorKind: failure.kind,
          status: response.status,
          latencyMs,
          model,
          route,
          group,
          response: body,
        };
      }

      return {
        connected: true,
        status: response.status,
        latencyMs,
        model,
        route,
        group,
        response: body,
      };
    } catch (error) {
      const classified = toClassifiedError(error);
      return {
        connected: false,
        errorKind: classified.kind,
        status: classified.status ?? 0,
        latencyMs: Date.now() - startedAt,
        model,
        route,
        group,
      };
    }
  };

  private extractKey(response: TokenKeyResponse): string {
    // newapi 二开真机：`POST /api/token/:id/key` 返回 `{success,message,data:{key}}`
    // （controller.GetTokenKey → common.ApiSuccess(gin.H{"key": GetFullKey()})，token.go:92-94 / gin.go:195-201）。
    // managementRequest 不剥 root.data → 此处须兼容「data 包装」与「裸 {key}」两种形态。
    const data = response.data;
    const source: Record<string, unknown> =
      data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : response;
    const key = source.key ?? source.token ?? source.api_key;
    if (typeof key !== "string" || key.length === 0) {
      throw new DeployNewApiClientError("unknown", "Token key response did not include a usable key.");
    }
    return key;
  }

  private managementRequest = async <T>(
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<T> => {
    if (!this.accessToken) {
      throw new DeployNewApiClientError(
        "auth",
        `Missing access token for ${this.userId}; resolve ${this.accessTokenRef} before calling deploy-api.`,
      );
    }

    const request = {
      method: options.method ?? "GET",
      token: this.accessToken,
      body: options.body,
      management: true,
    };
    const response = await this.rawRequest(path, request);
    const body = await parseResponseBody(response);
    // newapi 业务错码：HTTP 200 + body `{success:false, message:"..."}`（无 data）。
    // 必须显式检查顶层 success，否则上游 normalize 会拿到无 data 的 body → 全 fallback → 假象 unlimited / group default。
    // 仅在 body 为 JSON 对象且含 `success` 字段时触发；非对象/null/数组 → 不动（兼容退化场景与非管理 API 响应）。
    if (isBusinessFailureBody(body)) {
      const error = errorFromBusinessFailure(
        body as Record<string, unknown>,
        response.status,
        this.requestDiagnostics(path, request, {
          "content-type": "application/json",
          authorization: bearerAuthorizationHeader(request.token),
          "New-Api-User": this.userId,
        }),
      );
      logDeployNewApiDiagnostic("business-failure", error);
      throw error;
    }
    return body as T;
  };

  private rawRequest = async (
    path: string,
    options: {
      method: string;
      token: string;
      body?: unknown;
      headers?: Record<string, string>;
      management?: boolean;
      timeoutMs?: number;
    },
  ): Promise<Response> => {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const url = this.urlFor(path);
    const headers = {
      "content-type": "application/json",
      authorization: bearerAuthorizationHeader(options.token),
      ...options.headers,
      ...(options.management ? { "New-Api-User": this.userId } : {}),
    };
    const diagnostics = this.requestDiagnostics(path, options, headers);

    try {
      const response = await this.fetchImpl(url, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw await errorFromResponse(response, diagnostics);
      }

      return response;
    } catch (error) {
      if (error instanceof DeployNewApiClientError) {
        logDeployNewApiDiagnostic("request-failed", error);
        throw error;
      }
      if (isAbortError(error)) {
        const timeoutError = new DeployNewApiClientError("timeout", "deploy-api request timed out.", {
          details: {
            cause: error instanceof Error ? error.message : String(error),
            request: diagnostics,
          },
        });
        logDeployNewApiDiagnostic("request-timeout", timeoutError);
        throw timeoutError;
      }
      const networkError = new DeployNewApiClientError("network", "deploy-api network request failed.", {
        details: {
          cause: error instanceof Error ? error.message : String(error),
          request: diagnostics,
        },
      });
      logDeployNewApiDiagnostic("request-network-error", networkError);
      throw networkError;
    } finally {
      clearTimeout(timeout);
    }
  };

  private requestDiagnostics(
    path: string,
    options: { method: string; token: string; management?: boolean },
    headers: Record<string, string>,
  ): DeployNewApiRequestDiagnostics {
    const authorization = headers.authorization ?? headers.Authorization ?? "";
    const authorizationShape =
      authorization.length === 0
        ? "[missing]"
        : /^bearer\s+/i.test(authorization)
          ? "Bearer [redacted]"
          : "[present non-bearer]";
    return {
      url: redactSecret(this.urlFor(path)),
      path,
      method: options.method,
      management: options.management === true,
      userId: this.userId,
      headers: {
        authorization: authorizationShape,
        newApiUser: options.management ? headers["New-Api-User"] : undefined,
        contentType: headers["content-type"],
      },
      token: describeAccessTokenInput(options.token),
    };
  }

  private urlFor(path: string): string {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    return `${this.baseUrl}${normalizedPath}`;
  }
}

/**
 * 把查询参数附加到路径上。`undefined`/`null`/`NaN` 值跳过；其余以 `URLSearchParams` 编码。
 * 仅作用于 path 段（base URL 由 `urlFor` 拼接），保持 base URL 去尾斜杠等既有约定不变。
 */
export const withQuery = (path: string, params: Record<string, string | number | undefined | null>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
};

export const buildRelayPayload = (route: string, model: string, prompt: string): Record<string, unknown> => {
  if (route.includes("/v1/messages")) {
    return {
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: prompt }],
      stream: false,
    };
  }

  if (route.includes("/v1/chat/completions")) {
    return {
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      // dim2 探测最小体确定性（change 005-real-dual-probe · TODO-S3）：框住消耗 + 可逐字段断言。
      temperature: 0,
    };
  }

  return {
    model,
    input: prompt,
    max_output_tokens: 1,
    stream: false,
  };
};

export const redactSecret = (value: string): string =>
  value
    .replace(/authorization\s*:\s*bearer\s+[^,\s}]+/gi, "authorization: Bearer [redacted]")
    .replace(/bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9][A-Za-z0-9._-]{4,}/g, "sk-[redacted]");

const sanitizeUnknown = (value: unknown): unknown => {
  if (typeof value === "string") return redactSecret(value);
  if (Array.isArray(value)) return value.map(sanitizeUnknown);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
        key,
        key.toLowerCase() === "authorization" ? "Bearer [redacted]" : sanitizeUnknown(nested),
      ]),
    );
  }
  return value;
};

const errorFromResponse = async (
  response: Response,
  diagnostics: DeployNewApiRequestDiagnostics,
): Promise<DeployNewApiClientError> => {
  const body = await parseResponseBody(response);
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new DeployNewApiClientError(classifyResponse(response.status, text), response.statusText || text, {
    status: response.status,
    details: { response: text, request: diagnostics } satisfies DeployNewApiErrorDetails,
  });
};

const classifyResponse = (status: number, bodyText: string): DeployNewApiErrorKind => {
  const normalized = bodyText.toLowerCase();

  if (status === 401) return "auth";
  if (status === 403) return "permission";
  if (status === 402 || status === 429 || normalized.includes("quota")) return "quota";
  if (status === 408 || status === 504 || normalized.includes("timeout")) return "timeout";
  if (normalized.includes("model") && /(unavailable|not found|does not exist|invalid)/.test(normalized)) {
    return "model_unavailable";
  }
  if (status >= 500) return "server";
  return "unknown";
};

const parseResponseBody = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (!text) return null;

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return redactSecret(text);
  }
};

/**
 * 从 `/v1/models` 响应体解析可用模型 id 列表（change 005-real-dual-probe · TODO-S1）。
 * OpenAI ListModels 形态 `{object:"list", data:[{id, ...}]}`；剥 `root.data` 优先（兼容 newapi
 * `{success,data}` 包装），逐项取字符串 `id`。`data` 缺失/非数组/项无 string id → 跳过，
 * 整体异常 → `[]`（**不致 dim1 失败**，dim1 有效性只看 HTTP 2xx）。
 */
const extractModelIds = (body: unknown): string[] => {
  if (!body || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const rawData = "data" in record ? record.data : body;
  if (!Array.isArray(rawData)) return [];
  const ids: string[] = [];
  for (const entry of rawData) {
    if (entry && typeof entry === "object") {
      const id = (entry as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
  }
  return ids;
};

/**
 * 把 dim1/dim2 在 `rawRequest` 外层捕获的 error 收敛为分类结果片段（change 005-real-dual-probe · §4.1）。
 * `rawRequest` 在 HTTP 非 2xx/超时/网络时抛 `DeployNewApiClientError`（带 `kind`/`status`）——直接取其分类；
 * 非预期 error（理论上不该出现）兜底为 `unknown`。供两维原语转「返回带 errorKind 的结果对象、不抛」。
 */
const toClassifiedError = (error: unknown): { kind: DeployNewApiErrorKind; status?: number } => {
  if (error instanceof DeployNewApiClientError) {
    return { kind: error.kind, status: error.status };
  }
  return { kind: "unknown", status: undefined };
};

/**
 * 判定 body 是否为 newapi 业务失败响应（HTTP 200 + `{success:false}`）。
 * 仅当 body 是 JSON 对象（非数组、非 null）且 `success === false` 时返回 true；
 * 其余形态（字符串/null/数组/无 success 字段/success!==false）均返回 false，保留对非 newapi 响应的兼容。
 */
const isBusinessFailureBody = (body: unknown): boolean => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  if (!("success" in record)) return false;
  return record.success === false;
};

/**
 * 把业务失败 body 装配成 8-kind 分类 + 脱敏后的 DeployNewApiClientError。
 * message 内容按关键词归类（auth/permission/quota/unknown），原 message 经 redactSecret 后作为 details。
 * status 取 HTTP 状态（newapi 业务错通常仍是 200）。
 */
const errorFromBusinessFailure = (
  body: Record<string, unknown>,
  status: number,
  diagnostics: DeployNewApiRequestDiagnostics,
): DeployNewApiClientError => {
  const rawMessage = typeof body.message === "string" ? body.message : "";
  const normalized = rawMessage.toLowerCase();
  let kind: DeployNewApiErrorKind = "unknown";
  if (
    normalized.includes("unauthorized") ||
    normalized.includes("invalid access token") ||
    normalized.includes("invalid token")
  ) {
    kind = "auth";
  } else if (
    normalized.includes("permission") ||
    normalized.includes("forbidden") ||
    normalized.includes("access denied")
  ) {
    kind = "permission";
  } else if (normalized.includes("quota")) {
    kind = "quota";
  }
  const message = rawMessage.length > 0 ? rawMessage : "deploy-api business failure";
  return new DeployNewApiClientError(kind, message, {
    status,
    details: { response: rawMessage, request: diagnostics } satisfies DeployNewApiErrorDetails,
  });
};

const logDeployNewApiDiagnostic = (event: string, error: DeployNewApiClientError): void => {
  if (import.meta.env.MODE === "test") return;
  console.warn("[deploy-newapi-tool] deploy-api request diagnostic", {
    event,
    kind: error.kind,
    status: error.status,
    message: error.message,
    details: error.details,
  });
};

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
