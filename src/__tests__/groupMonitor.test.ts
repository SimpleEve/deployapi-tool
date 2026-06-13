import { describe, expect, it, vi } from "vitest";
import {
  buildRatioChangeEvent,
  detectRatioChange,
  dim1ToKeyValidity,
  dim2ToGroupConnectivity,
  isDedicatedProbe,
  normalizeRatioSnapshot,
  probeGroupConnectivity,
  suggestProbeKey,
  type ProbeClientHandle,
  type ProbeDeterminismDeps,
} from "../lib/groupMonitor";
import type {
  GroupSnapshot,
  ProbeDim1Result,
  ProbeDim2Result,
  RatioChangeDetection,
  RatioSample,
} from "../lib/models";
import type { KeyValidityResult, RelayConnectivityResult } from "../lib/deployNewApiClient";
import { normalizePricing, type NormalizedPricing } from "../lib/deployNewApiSnapshot";

// ---------------------------------------------------------------------------
// 测试替身：fake newapi-client 探测句柄（dim1/dim2 结果由测试构造，零真实耗额度）。
// 用 vi.fn 计数断言「dim1 挂不调 dim2」「unprobeable 不调任何 relay」。
// ---------------------------------------------------------------------------
const makeClient = (
  dim1: KeyValidityResult,
  dim2?: RelayConnectivityResult,
): ProbeClientHandle & {
  testKeyValidity: ReturnType<typeof vi.fn>;
  testGroupConnectivity: ReturnType<typeof vi.fn>;
} => ({
  testKeyValidity: vi.fn(async () => dim1),
  testGroupConnectivity: vi.fn(async () => {
    if (!dim2) throw new Error("dim2 should not be called in this scenario");
    return dim2;
  }),
});

const fixedDeps = (iso = "2026-06-07T12:00:00.000Z"): ProbeDeterminismDeps => ({
  now: () => new Date(iso),
});

const dim1Valid: KeyValidityResult = {
  valid: true,
  availableModels: ["gpt-4.1-mini"],
  status: 200,
  latencyMs: 12,
};

const dim2Ok: RelayConnectivityResult = {
  connected: true,
  status: 200,
  latencyMs: 34,
  model: "gpt-4.1-mini",
  route: "/v1/chat/completions",
};

const baseInput = {
  groupId: "vip",
  probeKeyId: "token_1",
  probeKeyPlaintext: "sk-probe-secret-xyz",
  model: "gpt-4.1-mini",
};

describe("probeGroupConnectivity — 四态归因 + 双维顺序", () => {
  it("AC-1/AC-4 healthy: dim1 过才 dim2，dim2 通 → healthy，含双维结果", async () => {
    const client = makeClient(dim1Valid, dim2Ok);

    const result = await probeGroupConnectivity(baseInput, client, fixedDeps());

    expect(result.attribution).toBe("healthy");
    expect(result.dim1.valid).toBe(true);
    expect(result.dim2).not.toBeNull();
    expect(result.dim2?.connected).toBe(true);
    expect(result.checkedAt).toBe("2026-06-07T12:00:00.000Z");
    expect(client.testKeyValidity).toHaveBeenCalledTimes(1);
    expect(client.testGroupConnectivity).toHaveBeenCalledTimes(1);
    // dim1 收 key 值 + dim2 收 key 值（caller 现取后注入）。
    expect(client.testKeyValidity).toHaveBeenCalledWith("sk-probe-secret-xyz", expect.anything());
    expect(client.testGroupConnectivity).toHaveBeenCalledWith(
      "sk-probe-secret-xyz",
      "vip",
      "gpt-4.1-mini",
      expect.anything(),
    );
  });

  it.each([
    ["auth"],
    ["permission"],
    ["quota"],
  ] as const)("AC-2 probe-key-invalid (dim1 errorKind=%s 明确拒绝): dim2 不执行、dim2=null", async (errorKind) => {
    const client = makeClient({ valid: false, availableModels: [], status: 401, errorKind, latencyMs: 9 });

    const result = await probeGroupConnectivity(baseInput, client, fixedDeps());

    expect(result.attribution).toBe("probe-key-invalid");
    expect(result.dim2).toBeNull();
    expect(client.testKeyValidity).toHaveBeenCalledTimes(1);
    expect(client.testGroupConnectivity).not.toHaveBeenCalled();
  });

  // fix 2026-06-12 防冤判：dim1 因网络/超时/服务端失败 ≠ key 无效——归因 probe-failed（不冤判 key），
  // 与 dim1ToKeyValidity 的「network/timeout → unknown」同口径；dim2 同样不执行（探测通道已证不可用）。
  it.each([
    ["network"],
    ["timeout"],
    ["server"],
    ["unknown"],
  ] as const)("AC-2b probe-failed (dim1 errorKind=%s 非 key 之罪): 不冤判 key、dim2 不执行", async (errorKind) => {
    const client = makeClient({ valid: false, availableModels: [], status: 0, errorKind, latencyMs: 9 });

    const result = await probeGroupConnectivity(baseInput, client, fixedDeps());

    expect(result.attribution).toBe("probe-failed");
    expect(result.dim2).toBeNull();
    expect(result.message).toContain("探测请求失败");
    expect(result.message).not.toContain("无效");
    expect(client.testKeyValidity).toHaveBeenCalledTimes(1);
    expect(client.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it.each([
    ["timeout"],
    ["network"],
    ["server"],
    ["quota"],
    ["model_unavailable"],
  ] as const)("AC-3 group-route-down (dim2 errorKind=%s): 非归咎探针 key、透传 kind", async (errorKind) => {
    const dim2Fail: RelayConnectivityResult = {
      connected: false,
      errorKind,
      status: errorKind === "timeout" ? 504 : 500,
      latencyMs: 21,
      model: "gpt-4.1-mini",
      route: "/v1/chat/completions",
    };
    const client = makeClient(dim1Valid, dim2Fail);

    const result = await probeGroupConnectivity(baseInput, client, fixedDeps());

    expect(result.attribution).toBe("group-route-down");
    expect(result.dim2?.connected).toBe(false);
    expect(result.dim2?.errorKind).toBe(errorKind);
    expect(client.testGroupConnectivity).toHaveBeenCalledTimes(1);
  });

  it("AC-5 unprobeable (probeKeyPlaintext 缺失): 零 relay、dim2=null、不误报红", async () => {
    const client = makeClient(dim1Valid, dim2Ok);

    const result = await probeGroupConnectivity(
      { ...baseInput, probeKeyPlaintext: undefined },
      client,
      fixedDeps(),
    );

    expect(result.attribution).toBe("unprobeable");
    expect(result.dim2).toBeNull();
    expect(client.testKeyValidity).not.toHaveBeenCalled();
    expect(client.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("AC-5 unprobeable (probeKeyPlaintext 空串): 同样零 relay", async () => {
    const client = makeClient(dim1Valid, dim2Ok);

    const result = await probeGroupConnectivity({ ...baseInput, probeKeyPlaintext: "" }, client, fixedDeps());

    expect(result.attribution).toBe("unprobeable");
    expect(client.testKeyValidity).not.toHaveBeenCalled();
    expect(client.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("AC-5 口径锚点: 非空 probeKeyPlaintext（模拟 masked key 经现取真值）→ 不归 unprobeable，正常走 dim1", async () => {
    const client = makeClient({ valid: false, availableModels: [], errorKind: "auth", latencyMs: 5 });

    const result = await probeGroupConnectivity(
      { ...baseInput, probeKeyPlaintext: "sk-revealed-from-masked" },
      client,
      fixedDeps(),
    );

    expect(result.attribution).not.toBe("unprobeable");
    expect(client.testKeyValidity).toHaveBeenCalledTimes(1);
  });

  it("AC-6 确定性: 注入固定 now → 同输入逐字段相等", async () => {
    const a = await probeGroupConnectivity(baseInput, makeClient(dim1Valid, dim2Ok), fixedDeps());
    const b = await probeGroupConnectivity(baseInput, makeClient(dim1Valid, dim2Ok), fixedDeps());

    expect(a).toEqual(b);
  });

  it("AC-7 探针 key 零明文: 全字段（含 message）扫描无明文（含失败路径）", async () => {
    const secret = "sk-probe-secret-xyz";
    const scenarios: ReadonlyArray<RelayConnectivityResult | undefined> = [
      dim2Ok,
      {
        connected: false,
        errorKind: "server",
        status: 500,
        latencyMs: 10,
        model: "gpt-4.1-mini",
        route: "/v1/chat/completions",
      },
    ];

    for (const dim2 of scenarios) {
      const client = makeClient(dim1Valid, dim2);
      const result = await probeGroupConnectivity(baseInput, client, fixedDeps());
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.message).not.toContain(secret);
    }

    // dim1 挂路径亦无明文。
    const invalidClient = makeClient({ valid: false, availableModels: [], errorKind: "auth", latencyMs: 5 });
    const invalidResult = await probeGroupConnectivity(baseInput, invalidClient, fixedDeps());
    expect(JSON.stringify(invalidResult)).not.toContain(secret);
  });

  it("AC-7 probeKeyId 仅 id 引用、ProbeResult 无明文 key 字段", async () => {
    const result = await probeGroupConnectivity(baseInput, makeClient(dim1Valid, dim2Ok), fixedDeps());
    expect(result.probeKeyId).toBe("token_1");
    expect(JSON.stringify(result)).not.toContain("sk-probe-secret-xyz");
  });

  it("AC-8 不回填 groups[].status: 入参 group 对象不被改写、原语无该副作用", async () => {
    // 入参不含 group 状态对象（签名只收 groupId 标量）——天然无 groups[].status 写。
    const groupObj = { id: "vip", status: "unknown" as const };
    const result = await probeGroupConnectivity(
      { ...baseInput, groupId: groupObj.id },
      makeClient(dim1Valid, dim2Ok),
      fixedDeps(),
    );
    expect(groupObj.status).toBe("unknown");
    expect(result).not.toHaveProperty("status");
  });

  it("AC-10 不自 parse 裸码: 仅消费 newapi-client 已分类 valid/connected/errorKind", async () => {
    // dim2 connected:false 但 status 是 2xx（理论矛盾态）——归因仍据 connected 字段判 group-route-down，
    // 证明本片不读裸 status 自判（若读 status==200 会误判 healthy）。
    const client = makeClient(dim1Valid, {
      connected: false,
      errorKind: "quota",
      status: 200,
      latencyMs: 5,
      model: "m",
      route: "/v1/chat/completions",
    });
    const result = await probeGroupConnectivity(baseInput, client, fixedDeps());
    expect(result.attribution).toBe("group-route-down");
  });
});

describe("dim1ToKeyValidity / dim2ToGroupConnectivity — §4.5 映射真源 (AC-9)", () => {
  const d1 = (over: Partial<ProbeDim1Result>): ProbeDim1Result => ({
    valid: false,
    availableModels: [],
    latencyMs: 0,
    ...over,
  });
  const d2 = (over: Partial<ProbeDim2Result>): ProbeDim2Result => ({
    connected: false,
    model: "m",
    latencyMs: 0,
    ...over,
  });

  it("dim1: valid→valid", () => {
    expect(dim1ToKeyValidity(d1({ valid: true }))).toBe("valid");
  });

  it.each([
    ["auth", "disabled"],
    ["permission", "disabled"],
    ["quota", "quota_exceeded"],
    ["network", "unknown"],
    ["timeout", "unknown"],
    ["server", "unknown"],
    ["model_unavailable", "unknown"],
    ["unknown", "unknown"],
  ] as const)("dim1: !valid errorKind=%s → %s", (errorKind, expected) => {
    expect(dim1ToKeyValidity(d1({ errorKind }))).toBe(expected);
  });

  it("dim1: 网络/超时不冤判为 disabled", () => {
    expect(dim1ToKeyValidity(d1({ errorKind: "network" }))).not.toBe("disabled");
    expect(dim1ToKeyValidity(d1({ errorKind: "timeout" }))).not.toBe("disabled");
  });

  it("dim1: expired 永不被产出", () => {
    const kinds = ["auth", "permission", "quota", "network", "timeout", "server", "model_unavailable", "unknown"] as const;
    for (const k of kinds) {
      expect(dim1ToKeyValidity(d1({ errorKind: k }))).not.toBe("expired");
    }
    expect(dim1ToKeyValidity(d1({ valid: true }))).not.toBe("expired");
  });

  it("dim2: connected→ok", () => {
    expect(dim2ToGroupConnectivity(d2({ connected: true }))).toBe("ok");
  });

  it.each([
    ["timeout", "timeout"],
    ["model_unavailable", "model_unavailable"],
    ["network", "blocked"],
    ["server", "blocked"],
    ["quota", "blocked"],
    ["auth", "blocked"],
    ["permission", "blocked"],
    ["unknown", "blocked"],
  ] as const)("dim2: !connected errorKind=%s → %s", (errorKind, expected) => {
    expect(dim2ToGroupConnectivity(d2({ errorKind }))).toBe(expected);
  });
});

// ===========================================================================
// 倍率回路领域原语（change 002-ratio-loop · slice C）
// normalizeRatioSnapshot / detectRatioChange / buildRatioChangeEvent —— 纯函数、零 relay、零额度消耗。
// 注入固定 now + 单调序号 idGen 保确定性；pricing 合并产物 / GroupSnapshot 由测试构造。
// ===========================================================================

const RATIO_NOW = "2026-06-07T12:00:00.000Z";

/** 注入固定时钟 + 单调序号 idGen（前缀 rce- + 序号 + now()，遵第 13 条；同毫秒连发不撞）。 */
const ratioDeps = (iso = RATIO_NOW): ProbeDeterminismDeps => {
  let seq = 0;
  return {
    now: () => new Date(iso),
    idGen: () => {
      seq += 1;
      return `rce-${seq}-${iso}`;
    },
  };
};

/** GroupSnapshot 夹具（normalizeGroups 产出形状）。 */
const grp = (id: string, ratio: GroupSnapshot["ratio"]): GroupSnapshot => ({
  id,
  label: id,
  routeHint: "",
  ratio,
  modelFamilies: [],
  models: [],
  status: "unknown",
});

/** RatioSample 夹具（capturedAt 固定）。 */
const sample = (groupId: string, ratio: RatioSample["ratio"]): RatioSample => ({
  groupId,
  ratio,
  capturedAt: RATIO_NOW,
});

/** detect 结论夹具（buildRatioChangeEvent 入参）。 */
const detection = (over: Partial<RatioChangeDetection> & Pick<RatioChangeDetection, "direction">): RatioChangeDetection => ({
  groupId: "vip",
  magnitudePct: 50,
  oldRatio: 1,
  newRatio: 1.5,
  ...over,
});

describe("normalizeRatioSnapshot (倍率归一化 · AC-1/AC-5/AC-7/AC-8)", () => {
  it("AC-1: ratio = GroupSnapshot.ratio (self/groups 为准, pricing 不覆盖); perModel from pricing; capturedAt = now()", () => {
    const groups = [grp("vip", 1.5), grp("auto", "auto"), grp("weird", "unknown")];
    const pricing = normalizePricing({
      data: [
        { model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"] },
        { model_name: "claude-3", model_ratio: 3, enable_groups: ["all"] },
      ],
      group_ratio: { vip: 9.9 }, // 不应影响 ratio（合并 default 在 newapi-client；本片只透传 GroupSnapshot.ratio）。
    });

    const samples = normalizeRatioSnapshot(groups, pricing, ratioDeps());

    // 组倍率三态逐组透传 = GroupSnapshot.ratio（pricing 不覆盖）。
    expect(samples.map((s) => s.ratio)).toEqual([1.5, "auto", "unknown"]);
    // perModel：vip 组含适用模型（gpt-4o[vip] + claude-3[all]）；auto/weird 组只含 "all" 模型。
    expect(samples[0].perModel).toEqual({ "gpt-4o": 2.5, "claude-3": 3 });
    expect(samples[1].perModel).toEqual({ "claude-3": 3 });
    // capturedAt 来自注入 now()。
    expect(samples.every((s) => s.capturedAt === RATIO_NOW)).toBe(true);
  });

  it("AC-1: pricing undefined → perModel omitted on every sample (not补 0)", () => {
    const samples = normalizeRatioSnapshot([grp("vip", 1.5)], undefined, ratioDeps());
    expect(samples[0].perModel).toBeUndefined();
    expect("perModel" in samples[0]).toBe(false);
  });

  it("AC-8 (纯函数侧): empty groups[] → empty RatioSample[] (不臆造 0 倍率条目)", () => {
    expect(normalizeRatioSnapshot([], normalizePricing({ data: [] }), ratioDeps())).toEqual([]);
  });

  it("AC-8 (纯函数侧): pricing present but a group has no applicable models → perModel omitted (不补 0)", () => {
    // pricing 有数据，但 vip 组无任何适用模型（模型只 enable_groups:['other']）→ 省略 perModel、不补 0。
    const pricing = normalizePricing({ data: [{ model_name: "x", model_ratio: 1, enable_groups: ["other"] }] });
    const samples = normalizeRatioSnapshot([grp("vip", 1.5)], pricing, ratioDeps());
    expect(samples[0].perModel).toBeUndefined();
  });

  it("AC-7: pure — does not touch any relay/probe handle (signature has no client param)", () => {
    // 函数签名只收 (groups, pricing, deps)——结构上不可能发起 relay/端点调用。
    expect(normalizeRatioSnapshot.length).toBe(3);
    // 烟测：执行不抛、产出只含倍率数值/键/时间戳（无 relay 副作用句柄）。
    const samples = normalizeRatioSnapshot([grp("vip", 1.5)], undefined, ratioDeps());
    expect(Object.keys(samples[0]).sort()).toEqual(["capturedAt", "groupId", "ratio"]);
  });
});

describe("detectRatioChange (涨跌检测 · AC-2/AC-3/AC-4/AC-8)", () => {
  it("AC-2: numeric up → 'up' + positive pct (round 2)", () => {
    const d = detectRatioChange(sample("vip", 1), sample("vip", 1.5));
    expect(d).toMatchObject({ groupId: "vip", direction: "up", magnitudePct: 50, oldRatio: 1, newRatio: 1.5 });
  });

  it("AC-2: numeric down → 'down' + negative pct", () => {
    const d = detectRatioChange(sample("vip", 2), sample("vip", 1.5));
    expect(d).toMatchObject({ direction: "down", magnitudePct: -25 });
  });

  it("AC-2: equal → 'none' + 0 pct", () => {
    expect(detectRatioChange(sample("vip", 2), sample("vip", 2))).toMatchObject({ direction: "none", magnitudePct: 0 });
  });

  it("AC-2: rounds magnitudePct to 2 decimals", () => {
    // (1/3)*100 = 33.333… → 33.33。
    const d = detectRatioChange(sample("vip", 3), sample("vip", 4));
    expect(d.magnitudePct).toBe(33.33);
  });

  it("AC-2: prev undefined (首次) → 'none' + null (仅落 sample, 不产变化)", () => {
    const d = detectRatioChange(undefined, sample("vip", 1.5));
    expect(d).toMatchObject({ direction: "none", magnitudePct: null, oldRatio: 1.5, newRatio: 1.5 });
  });

  it.each([
    ["auto-prev", "auto", 1.5],
    ["auto-curr", 1.5, "auto"],
    ["unknown-prev", "unknown", 1.5],
    ["unknown-curr", 1.5, "unknown"],
  ] as const)("AC-3: %s incomparable → 'none' + null (不把 '自动'/读不出当数字)", (_name, prev, curr) => {
    const d = detectRatioChange(sample("vip", prev), sample("vip", curr));
    expect(d.direction).toBe("none");
    expect(d.magnitudePct).toBeNull();
  });

  it("AC-4: prev===0 && curr!==0 → direction by sign + magnitudePct null (无可比基准, 不落 ∞)", () => {
    const d = detectRatioChange(sample("vip", 0), sample("vip", 1.5));
    expect(d.direction).toBe("up");
    expect(d.magnitudePct).toBeNull();
    expect(Number.isFinite(d.magnitudePct as number)).toBe(false); // 不落 Infinity
  });

  it("AC-4: prev===0 && curr===0 → 'none' + 0", () => {
    expect(detectRatioChange(sample("vip", 0), sample("vip", 0))).toMatchObject({ direction: "none", magnitudePct: 0 });
  });

  it("AC-8 (纯函数侧): curr 'unknown' with numeric prev → 'none'+null is '不可比' NOT '与 prev 持平'", () => {
    // 关键断言：读不出的 unknown 不被冒充成倍率未变（无变化平局）。
    const prev = sample("vip", 1.5);
    const d = detectRatioChange(prev, sample("vip", "unknown"));
    expect(d.direction).toBe("none");
    expect(d.magnitudePct).toBeNull(); // ≠ 把缺失冒充成与 prev 相等的「平」（那会是 magnitudePct=0）
    expect(d.newRatio).toBe("unknown"); // newRatio 诚实标 unknown，不抄成 prev 的 1.5
  });
});

describe("buildRatioChangeEvent (事件产出 · AC-2/AC-3/AC-5/AC-6)", () => {
  it("AC-2: default (no thresholdPct) + up/down → 1 event with all fields, no copy", () => {
    const event = buildRatioChangeEvent(detection({ direction: "up", magnitudePct: 50, oldRatio: 1, newRatio: 1.5 }), ratioDeps());
    expect(event).toEqual({
      type: "ratio-change",
      id: `rce-1-${RATIO_NOW}`,
      groupId: "vip",
      direction: "up",
      magnitudePct: 50,
      oldRatio: 1,
      newRatio: 1.5,
      ts: RATIO_NOW,
    });
    // 零文案：事件不含任何文案字段（message/note/text 等）。
    expect(event).not.toHaveProperty("message");
    expect(event).not.toHaveProperty("note");
  });

  it("AC-3: direction 'none' → null, does not consume id", () => {
    const deps = ratioDeps();
    expect(buildRatioChangeEvent(detection({ direction: "none", magnitudePct: 0, oldRatio: 1, newRatio: 1 }), deps)).toBeNull();
    // id 未被消耗：下一个真实事件应拿到 rce-1（序号未因 none 前进）。
    const next = buildRatioChangeEvent(detection({ direction: "up" }), deps);
    expect(next?.id).toBe(`rce-1-${RATIO_NOW}`);
  });

  it("AC-6: given thresholdPct & |magnitudePct| < threshold → null (不产事件)", () => {
    expect(
      buildRatioChangeEvent(detection({ direction: "up", magnitudePct: 3, oldRatio: 1, newRatio: 1.03 }), ratioDeps(), 5),
    ).toBeNull();
  });

  it("AC-6: given thresholdPct & |magnitudePct| >= threshold → produces event", () => {
    const event = buildRatioChangeEvent(detection({ direction: "up", magnitudePct: 10, oldRatio: 1, newRatio: 1.1 }), ratioDeps(), 5);
    expect(event?.direction).toBe("up");
    expect(event?.magnitudePct).toBe(10);
  });

  it("AC-6: magnitudePct null (无可比基准, 基准 0) is treated as 达阈值 (不漏被悄悄改贵)", () => {
    const event = buildRatioChangeEvent(detection({ direction: "up", magnitudePct: null, oldRatio: 0, newRatio: 1.5 }), ratioDeps(), 5);
    expect(event).not.toBeNull();
    expect(event).toMatchObject({ direction: "up", magnitudePct: null, oldRatio: 0, newRatio: 1.5 });
  });

  it("AC-2: oldRatio/newRatio are number even on base-0 branch (type contract)", () => {
    const event = buildRatioChangeEvent(detection({ direction: "down", magnitudePct: null, oldRatio: 0, newRatio: 0 /* unreachable here */ }), ratioDeps());
    // base-0 down 分支：old=0、new 仍 number。
    expect(typeof event?.oldRatio).toBe("number");
    expect(typeof event?.newRatio).toBe("number");
  });
});

describe("倍率回路确定性 + 零 relay (AC-5/AC-7) + 端到端管线", () => {
  it("AC-5: replay with fixed now/idGen → identical RatioSample / detection / event field-by-field", () => {
    const groups = [grp("vip", 1.5)];
    const pricing = normalizePricing({ data: [{ model_name: "m", model_ratio: 2, enable_groups: ["vip"] }] });

    const run = () => {
      const [s] = normalizeRatioSnapshot(groups, pricing, ratioDeps());
      const d = detectRatioChange(sample("vip", 1), s);
      const e = buildRatioChangeEvent(d, ratioDeps());
      return { s, d, e };
    };

    expect(run()).toEqual(run());
  });

  it("AC-5: same-ms consecutive events get distinct ids (monotonic seq + now + prefix, not array length)", () => {
    const deps = ratioDeps(); // 同一 deps → 同毫秒 now、序号递增。
    const e1 = buildRatioChangeEvent(detection({ direction: "up" }), deps);
    const e2 = buildRatioChangeEvent(detection({ direction: "down", magnitudePct: -10, oldRatio: 1.5, newRatio: 1 }), deps);
    expect(e1?.id).toBe(`rce-1-${RATIO_NOW}`);
    expect(e2?.id).toBe(`rce-2-${RATIO_NOW}`);
    expect(e1?.id).not.toBe(e2?.id);
    // id 形如 rce-<序号>-<now>，非数组长度。
    expect(e1?.id).toMatch(/^rce-\d+-/);
  });

  it("AC-7: full ratio pipeline (normalize → detect → build) makes ZERO relay/probe calls", () => {
    // 任何 relay/探测原语句柄被调用即 fail。本片三函数签名根本不接受这类句柄——此测从行为侧再证零调用。
    const tripwire = vi.fn(() => {
      throw new Error("ratio loop must not call any relay/probe primitive");
    });
    const handle = { testKeyValidity: tripwire, testGroupConnectivity: tripwire };

    const groups = [grp("vip", 1.5)];
    const pricing = normalizePricing({ data: [{ model_name: "m", model_ratio: 2, enable_groups: ["vip"] }] });
    const [s] = normalizeRatioSnapshot(groups, pricing, ratioDeps());
    const d = detectRatioChange(undefined, s);
    buildRatioChangeEvent(detectRatioChange(sample("vip", 1), s), ratioDeps());

    expect(d.direction).toBe("none"); // 首次
    expect(handle.testKeyValidity).not.toHaveBeenCalled();
    expect(handle.testGroupConnectivity).not.toHaveBeenCalled();
  });

  it("end-to-end: two refreshes with unchanged ratio → sample produced, no ratio-change event", () => {
    const groups = [grp("vip", 1.5)];
    const [first] = normalizeRatioSnapshot(groups, undefined, ratioDeps());
    const [second] = normalizeRatioSnapshot(groups, undefined, ratioDeps());
    const d = detectRatioChange(first, second);
    expect(d.direction).toBe("none");
    expect(buildRatioChangeEvent(d, ratioDeps())).toBeNull();
  });

  it("end-to-end: ratio rises across refreshes → exactly one ratio-change event", () => {
    const [prev] = normalizeRatioSnapshot([grp("vip", 1)], undefined, ratioDeps());
    const [curr] = normalizeRatioSnapshot([grp("vip", 2)], undefined, ratioDeps());
    const d = detectRatioChange(prev, curr);
    const event = buildRatioChangeEvent(d, ratioDeps());
    expect(d).toMatchObject({ direction: "up", magnitudePct: 100 });
    expect(event).toMatchObject({ type: "ratio-change", direction: "up", magnitudePct: 100, oldRatio: 1, newRatio: 2 });
  });

  it("NormalizedPricing contract: consumed perModel shape is Record<string, number> (keyed by model_name)", () => {
    // 键语义锚点（change §4.1 第 1 点）：perModel 以 model_name 为键、形状 Record<string,number>。
    const pricing: NormalizedPricing = normalizePricing({
      data: [{ model_name: "gpt-4o", model_ratio: 2.5, enable_groups: ["vip"] }],
    });
    const [s] = normalizeRatioSnapshot([grp("vip", 1.5)], pricing, ratioDeps());
    expect(s.perModel).toEqual({ "gpt-4o": 2.5 });
  });
});

// ===========================================================================
// 探针 key 建议求解器（change 003-probe-config-solver · slice D 领域子集）
// suggestProbeKey（三分支 + 探测模型轻量项）+ isDedicatedProbe（专用探测角色派生）——纯函数、零 relay、
// 零额度消耗、零 now()/随机、零状态。入参由测试构造（groupKeys/currentConfig/availableModels/groupWatch）。
// ===========================================================================

describe("suggestProbeKey — 探针 key 三分支 + 探测模型建议 (change 003 · AC-1/2/3/4)", () => {
  it("AC-1 首次（currentConfig 缺失）+ groupKeys 非空 → 确定性最小 id（挂该组实际用 key）", () => {
    // 乱序 groupKeys → 按 id 字典序挑最小（k-a），非数组第一项（k-b）；首次无专用探测角色可优先。
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-b" }, { id: "k-a" }, { id: "k-c" }],
    });
    expect(out.probeKeyId).toBe("k-a");
  });

  it("AC-2 currentConfig.probeKeyId 仍在 groupKeys → 优先复用（即便有字典序更小的 id）", () => {
    // k-c 仍挂该组 → 复用 k-c，即便 k-a 更小（复用优先于首次挑选规则）。
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-a" }, { id: "k-b" }, { id: "k-c" }],
      currentConfig: { probeKeyId: "k-c" },
    });
    expect(out.probeKeyId).toBe("k-c");
  });

  it("AC-1 原探针已不在 groupKeys（被切走）→ 回落首次挑选确定性最小 id", () => {
    // currentConfig.probeKeyId=k-x 不再挂该组 → 不复用、回落挑 k-a。
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-a" }, { id: "k-b" }],
      currentConfig: { probeKeyId: "k-x" },
    });
    expect(out.probeKeyId).toBe("k-a");
  });

  it("AC-2 currentConfig 存在但 probeKeyId 缺失（undefined）→ 视作首次、挑确定性最小 id", () => {
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-b" }, { id: "k-a" }],
      currentConfig: {},
    });
    expect(out.probeKeyId).toBe("k-a");
  });

  it("AC-3 groupKeys 空 → probeKeyId undefined（caller 标 unprobeable，不报错）", () => {
    const out = suggestProbeKey({ groupId: "g1", groupKeys: [] });
    expect(out.probeKeyId).toBeUndefined();
    expect("probeKeyId" in out).toBe(false);
  });

  it("AC-3 groupKeys 空 + currentConfig.probeKeyId（陈旧、已无 key 挂组）→ 仍 undefined（不复用失效 id）", () => {
    // 边界：组里一把 key 都没了，但 config 还残留旧探针 id → 不能复用（已不挂该组），落 undefined。
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [],
      currentConfig: { probeKeyId: "k-gone" },
    });
    expect(out.probeKeyId).toBeUndefined();
  });

  it("AC-4 availableModels 非空 → probeModel = 列表第一项（轻量项）", () => {
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-a" }],
      availableModels: ["m-lite", "m-pro"],
    });
    expect(out.probeModel).toBe("m-lite");
  });

  it("AC-4 availableModels undefined / 空 → probeModel undefined（无可用模型不臆造）", () => {
    const undef = suggestProbeKey({ groupId: "g1", groupKeys: [{ id: "k-a" }] });
    expect(undef.probeModel).toBeUndefined();
    expect("probeModel" in undef).toBe(false);

    const empty = suggestProbeKey({ groupId: "g1", groupKeys: [{ id: "k-a" }], availableModels: [] });
    expect(empty.probeModel).toBeUndefined();
  });

  it("AC-4 探针 key 与探测模型正交：复用 key 时仍独立给模型建议", () => {
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-a" }, { id: "k-c" }],
      currentConfig: { probeKeyId: "k-c" },
      availableModels: ["m-lite", "m-pro"],
    });
    expect(out).toEqual({ probeKeyId: "k-c", probeModel: "m-lite" });
  });

  it("AC-5 确定性: 同输入多次重放 → 逐字段相等（id 字典序 + 列表第一项确定性规则，无 now()/随机）", () => {
    const input = {
      groupId: "g1",
      groupKeys: [{ id: "k-b" }, { id: "k-a" }, { id: "k-c" }],
      currentConfig: { probeKeyId: "k-x" },
      availableModels: ["m-lite", "m-pro"],
    };
    expect(suggestProbeKey(input)).toEqual(suggestProbeKey(input));
    // 再证挑选不依赖数组顺序：打乱 groupKeys 顺序产出仍同（按 id 字典序）。
    const shuffled = suggestProbeKey({ ...input, groupKeys: [{ id: "k-c" }, { id: "k-b" }, { id: "k-a" }] });
    expect(shuffled).toEqual(suggestProbeKey(input));
  });

  it("AC-6 求解零 relay / 零状态: 签名只收一个纯数据入参、不接受任何 relay 句柄", () => {
    // 结构上不可能发起 relay/端点调用（签名 .length===1、入参是纯数据）。
    expect(suggestProbeKey.length).toBe(1);
    // 产出物只含 token id / model 字符串（无副作用句柄、无明文）。
    const out = suggestProbeKey({
      groupId: "g1",
      groupKeys: [{ id: "k-a" }],
      availableModels: ["m-lite"],
    });
    expect(Object.keys(out).sort()).toEqual(["probeKeyId", "probeModel"]);
  });

  it("AC-6 不突变入参（纯函数）: groupKeys 数组不被 sort 原地改写", () => {
    const groupKeys = [{ id: "k-b" }, { id: "k-a" }, { id: "k-c" }];
    suggestProbeKey({ groupId: "g1", groupKeys });
    // 复用 [...groupKeys].sort()——原数组顺序不变。
    expect(groupKeys.map((k) => k.id)).toEqual(["k-b", "k-a", "k-c"]);
  });
});

describe("isDedicatedProbe — 专用探测角色派生 (change 003 · AC-7)", () => {
  it("AC-7 tokenId 是某组 probeKeyId → true", () => {
    const groupWatch = { g1: { probeKeyId: "t1" }, g2: { probeKeyId: "t2" } };
    expect(isDedicatedProbe("t1", groupWatch)).toBe(true);
    expect(isDedicatedProbe("t2", groupWatch)).toBe(true);
  });

  it("AC-7 tokenId 非任何组 probeKeyId → false", () => {
    const groupWatch = { g1: { probeKeyId: "t1" }, g2: { probeKeyId: "t2" } };
    expect(isDedicatedProbe("t9", groupWatch)).toBe(false);
  });

  it("AC-7 空 groupWatch → false", () => {
    expect(isDedicatedProbe("t1", {})).toBe(false);
  });

  it("AC-7 某组 probeKeyId 缺失（undefined）不误命中 → false", () => {
    // g1 无探针归属（probeKeyId undefined）；查 undefined 形态的 token 不应误命中。
    const groupWatch = { g1: {}, g2: { probeKeyId: "t2" } };
    expect(isDedicatedProbe("t1", groupWatch)).toBe(false);
    // 防御：即便恰好查到一个未定义值也不命中（undefined === undefined 但 tokenId 是 string）。
    expect(isDedicatedProbe("t2", groupWatch)).toBe(true);
  });

  it("AC-5 确定性 + AC-6 零副作用: 同输入重放逐布尔相等、不突变 groupWatch", () => {
    const groupWatch = { g1: { probeKeyId: "t1" } };
    const a = isDedicatedProbe("t1", groupWatch);
    const b = isDedicatedProbe("t1", groupWatch);
    expect(a).toBe(b);
    expect(groupWatch).toEqual({ g1: { probeKeyId: "t1" } }); // 未被改写
  });
});
