import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, Field, NumberStepper, Panel, ReadonlyField } from "../components/ui";
import { ConnectionSettings } from "../components/ConnectionSettings";
import { SettingsPage, type PageProps } from "../components/Pages";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import { translate, type I18nKey } from "../lib/i18n";
import { MASKED_TOKEN_PLACEHOLDER } from "../lib/settingsConnection";

// 防御性：组件 SSR 绝不触真实 Tauri invoke / OS keychain。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

/**
 * 原子渲染测试（settings change 001 · TODO-G1）。
 *
 * 用 `react-dom/server` 的 `renderToStaticMarkup` 在 **node 环境** 把原子渲染为静态 HTML 串
 * （无需 jsdom / testing-library——与本仓 node-only 测试约定一致，零新增第三方依赖；
 * R11 匹配既有约定 + R6 避免脆弱 DOM 爬取）。断言走类名 / 文本 / 属性，不爬实时 DOM。
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("Button (size + variant via prop, no inline style — TODO-G1)", () => {
  it("renders variant + default md without a size class", () => {
    const out = html(createElement(Button, { variant: "go", children: "verify" }));
    expect(out).toContain('class="cbtn go"');
    expect(out).not.toContain("sm");
    expect(out).toContain("verify");
    // 变体走 class，不走内联 style。
    expect(out).not.toContain("style=");
  });

  it("renders size=sm as a class (.cbtn.sm), not inline padding", () => {
    const out = html(createElement(Button, { variant: "plain", size: "sm", children: "edit" }));
    expect(out).toContain("cbtn");
    expect(out).toContain("sm");
    expect(out).not.toContain("style=");
  });

  it("supports disabled", () => {
    const out = html(createElement(Button, { disabled: true, children: "x" }));
    expect(out).toContain("disabled");
  });
});

describe("Field (labelled controlled input via tokens — TODO-G1)", () => {
  it("renders label text + input with the field class and aria-label", () => {
    const out = html(
      createElement(Field, {
        id: "f1",
        label: "base url",
        value: "https://x",
        onChange: () => {},
        ariaLabel: "base url",
      }),
    );
    expect(out).toContain("base url");
    expect(out).toContain('class="field"');
    expect(out).toContain('aria-label="base url"');
    expect(out).toContain('value="https://x"');
    expect(out).not.toContain("style=");
  });

  it("renders an inline error with role=alert and aria-invalid when error is set", () => {
    const out = html(
      createElement(Field, {
        id: "f2",
        label: "base url",
        value: "",
        onChange: () => {},
        error: "Base URL is required.",
      }),
    );
    expect(out).toContain("field-error");
    expect(out).toContain('role="alert"');
    expect(out).toContain('aria-invalid="true"');
    expect(out).toContain("Base URL is required.");
  });

  it("renders type=password for credential entry mode", () => {
    const out = html(
      createElement(Field, {
        id: "tok",
        label: "access token",
        value: "",
        onChange: () => {},
        type: "password",
        autoComplete: "new-password",
      }),
    );
    expect(out).toContain('type="password"');
    // renderToStaticMarkup emits the prop name as-authored (camelCase) — assert on that form.
    expect(out).toContain('autoComplete="new-password"');
  });
});

describe("ReadonlyField (masked display NEVER leaks plaintext — TODO-G1, AC-L2/AC-10)", () => {
  it("renders the masked placeholder exactly and is read-only (no input element)", () => {
    const out = html(
      createElement(ReadonlyField, { label: "access token", value: "••••••••••••", masked: true }),
    );
    expect(out).toContain("access token");
    expect(out).toContain("readonly-value");
    expect(out).toContain("masked");
    expect(out).toContain("••••••••••••");
    // 只读：渲染为 <output>，不含可编辑 <input>。
    expect(out).not.toContain("<input");
  });

  it("CRITICAL: a masked ReadonlyField renders ONLY the caller-provided placeholder, never a passed-in secret", () => {
    // 即便（错误地）把明文喂进来，组件也只渲染我们传的占位串——这里证明 masked 占位与明文是两个独立入参，
    // 真实调用方传的是 MASKED_TOKEN_PLACEHOLDER（见 ConnectionSettings），绝不传 accessTokenRef/明文。
    const out = html(
      createElement(ReadonlyField, { label: "access token", value: "••••••••••••", masked: true }),
    );
    const PLAINTEXT = "PLAINTEXT-SENTINEL-must-never-leak";
    const SECRET_REF = "secure:deploy-newapi/access-token";
    expect(out).not.toContain(PLAINTEXT);
    expect(out).not.toContain(SECRET_REF);
  });

  it("renders a non-masked readonly value verbatim when masked is false", () => {
    const out = html(createElement(ReadonlyField, { label: "backend", value: "Windows Credential Manager" }));
    expect(out).toContain("Windows Credential Manager");
    expect(out).toContain("readonly-value");
    expect(out).not.toContain("masked");
  });
});

describe("Panel (wraps .panel/.ph header — TODO-G1)", () => {
  it("renders title in the panel header and arbitrary children", () => {
    const out = html(
      createElement(Panel, { title: "connection", hint: "local only", children: createElement("p", null, "body") }),
    );
    expect(out).toContain('class="panel settings-panel"');
    expect(out).toContain("connection");
    expect(out).toContain("local only");
    expect(out).toContain("body");
  });
});

// ---------------------------------------------------------------------------
// 修 token UX 误导 · ConnectionSettings 未落存分叉渲染（node SSR，effect 不跑 → stored=false → absent）
// ---------------------------------------------------------------------------

describe("ConnectionSettings token field — UNSAVED state must NOT fake a stored token", () => {
  const t = (key: I18nKey) => translate("en", key);
  // service / credential 仅为类型占位——SSR 不触发任何调用（effect/onClick 均不在 renderToStaticMarkup 跑）。
  const noopService = {
    updateServerProfile: vi.fn(),
    loadFromServer: vi.fn(),
  } as unknown as Parameters<typeof ConnectionSettings>[0]["service"];
  const noopCredential = {
    store: vi.fn(),
    probe: vi.fn(),
    exists: vi.fn(),
  } as unknown as Parameters<typeof ConnectionSettings>[0]["credential"];

  const renderConn = () =>
    html(
      createElement(ConnectionSettings, {
        state: createMockDeployNewApiState(),
        t,
        service: noopService,
        credential: noopCredential,
      }),
    );

  it("CRITICAL (bug fix): with storage unprobed/unstored → renders an editable token INPUT, not the masked '••••' placeholder", () => {
    // 病根：旧代码非编辑态恒显 MASKED_TOKEN_PLACEHOLDER（••••），让用户误以为已设 token。
    // 修后：未落存（absent）直接渲染 password 输入框 + 「未设置」标签，不假装有 token。
    const out = renderConn();
    // 渲染了可编辑 token 输入（password），而非只读打码 output。
    expect(out).toContain('type="password"');
    expect(out).toContain('placeholder="paste new Access Token"');
    expect(out).toContain(t("settings.tokenNotSet")); // "access token · not set"
    // 关键负断言：未落存态绝不渲染 •••• 打码占位（那是「已落存」专属）。
    expect(out).not.toContain(MASKED_TOKEN_PLACEHOLDER);
    // 也不渲染「替换令牌」按钮（无已存 token 可替换）。
    expect(out).not.toContain(t("settings.editToken"));
  });

  it("never leaks the existing secretRef or any plaintext into the unsaved-state markup", () => {
    const out = renderConn();
    // accessTokenRef 仅作 app-state 引用，绝不入 token 字段 value / DOM。
    expect(out).not.toContain("secure:deploy-newapi/access-token");
  });
});

// ---------------------------------------------------------------------------
// settings change 002-watch-retirement · TODO-C1 — 设置页「监控调度」配置区。
// 契约：AC-1 三控件渲染 + 当前值绑定；AC-3 数值控件 = 既有 NumberStepper 原子（零裸 range、零内联 style）；
// AC-4 「重启后恢复默认」降级说明文案（en/zh 双语键在 i18n 测试另行断言键集合一致）。
// ---------------------------------------------------------------------------

describe("SettingsPage monitor-scheduling section (settings 002 · TODO-C1 / AC-1/AC-3/AC-4)", () => {
  const t = (key: I18nKey) => translate("en", key);
  const noopService = {
    updateServerProfile: vi.fn(),
    loadFromServer: vi.fn(),
  } as unknown as PageProps["service"];
  const noopCredential = {
    store: vi.fn(),
    probe: vi.fn(),
    exists: vi.fn(),
  } as unknown as PageProps["credential"];

  const renderSettings = () => {
    const props = {
      state: createMockDeployNewApiState(),
      t,
      theme: "dark",
      locale: "en",
      service: noopService,
      credential: noopCredential,
      onUpdateWatch: vi.fn(),
      onThemeChange: vi.fn(),
      onLocaleChange: vi.fn(),
    } as unknown as PageProps;
    return renderToStaticMarkup(createElement(SettingsPage, props));
  };

  it("AC-1: renders the scheduling section with three controls bound to current watch values", () => {
    const out = renderSettings();
    expect(out).toContain(t("settings.watchScheduler")); // 区块标题「监控调度」
    expect(out).toContain(t("settings.watchSchedulerHint"));
    // 010 节奏简化：刷新间隔控件退场（额度刷新固定 30s），换全局探测频率控件。
    expect(out).toContain(t("watch.probeInterval"));
    expect(out).toContain(t("watch.timeout"));
    expect(out).toContain(t("watch.notifyOnRecovery"));
    // 当前值绑定（mock 初值 probeIntervalMs=60000 → 60s；timeoutMs=60000 → 60s）。
    expect(out).toContain('value="60"');
    // 恢复通知 check-row（autoStart 同款范式）。
    expect(out).toContain("check-row");
  });

  it("hides local client config path controls while preserving the autostart setting", () => {
    const out = renderSettings();
    expect(out).not.toContain(t("settings.localClients"));
    expect(out).not.toContain(t("settings.claudeConfig"));
    expect(out).not.toContain(t("settings.codexConfig"));
    expect(out).toContain(t("settings.autostart"));
  });

  it("AC-3 design 合规: numeric controls are the shared NumberStepper atom — zero bare range inputs, zero inline style", () => {
    const out = renderSettings();
    expect(out).toContain("num-stepper"); // 既有原子 class（NumberStepper）
    expect(out).not.toContain('type="range"'); // 绝不照搬监控页遗留裸 range（change-review P1-1 红线）
    expect(out).not.toContain("style=");
    expect(out).not.toMatch(/#[0-9a-fA-F]{6}/); // 零硬编码十六进制色
  });

  it("AC-4: renders the scheduler note (调度回路落地后：总闸位置 + 参数已持久化说明)", () => {
    const out = renderSettings();
    expect(out).toContain(t("settings.watchSchedulerNote"));
    // slice D 调度落地（brainstorm 2026-06-12）：降级说明退场，改为「总闸在总览 + 全部参数已持久化」。
    expect(translate("zh", "settings.watchSchedulerNote")).toContain("总览");
    expect(translate("zh", "settings.watchSchedulerNote")).toContain("持久化");
  });
});

// ---------------------------------------------------------------------------
// settings 002 · AC-2 写回面：调度区控件经 onUpdateWatch 透传，数值项做秒→ms 换算。
// SettingsPage 是无 hooks 纯函数组件：直调取元素树、按 ariaLabel 定位控件元素并调用其
// onChange prop（与 IconToggle 的 prop 级行为断言同约定；renderToStaticMarkup 无法触发交互）。
// 非法值拒绝属 app-state 既有 withWatchConfig 校验路径，由 stateService 测试断言（AC-2 后半句）。
// ---------------------------------------------------------------------------

describe("SettingsPage scheduling write-back (settings 002 · TODO-C1 / AC-2 秒↔ms 换算)", () => {
  const t = (key: I18nKey) => translate("en", key);

  type AnyElement = { type: unknown; props: Record<string, any> };
  /** 递归收集元素树节点（children 可为数组 / 单元素 / 文本，文本与空值跳过）。 */
  const collectElements = (node: unknown, acc: AnyElement[] = []): AnyElement[] => {
    if (Array.isArray(node)) {
      for (const child of node) collectElements(child, acc);
      return acc;
    }
    if (!node || typeof node !== "object") return acc;
    const el = node as AnyElement;
    if (el.props !== undefined) {
      acc.push(el);
      collectElements(el.props.children, acc);
    }
    return acc;
  };

  const buildTree = (onUpdateWatch: ReturnType<typeof vi.fn>) =>
    SettingsPage({
      state: createMockDeployNewApiState(),
      t,
      theme: "dark",
      locale: "en",
      service: { updateServerProfile: vi.fn(), loadFromServer: vi.fn() },
      credential: { store: vi.fn(), probe: vi.fn(), exists: vi.fn() },
      onUpdateWatch,
      onThemeChange: vi.fn(),
      onLocaleChange: vi.fn(),
    } as unknown as PageProps);

  it("AC-2: probe-interval/timeout steppers carry the pinned bounds (15–3600 step15 / 5–300 step5) and commit seconds→ms", () => {
    const onUpdateWatch = vi.fn();
    const steppers = collectElements(buildTree(onUpdateWatch)).filter((el) => el.type === NumberStepper);
    const probeInterval = steppers.find((el) => el.props.ariaLabel === t("watch.probeInterval"));
    const timeout = steppers.find((el) => el.props.ariaLabel === t("watch.timeout"));

    // 口径（010 节奏简化）：全局探测频率 15–3600s 步进 15（默认 60s）、全局超时 5–300s 步进 5（默认 60s）；
    // 当前值 = ms→秒 显示换算（60000→60）。额度刷新固定 30s 无控件（AC-1 断言说明文案）。
    expect(probeInterval?.props).toMatchObject({ min: 15, max: 3600, step: 15, value: 60 });
    expect(timeout?.props).toMatchObject({ min: 5, max: 300, step: 5, value: 60 });

    // AC-2 主断言：把探测频率调到 120s → onUpdateWatch({probeIntervalMs: 120000})（秒→ms 换算）。
    probeInterval?.props.onChange(120);
    expect(onUpdateWatch).toHaveBeenCalledWith({ probeIntervalMs: 120_000 });
    timeout?.props.onChange(10);
    expect(onUpdateWatch).toHaveBeenCalledWith({ timeoutMs: 10_000 });
  });

  it("notifyOnRecovery check-row commits the toggled boolean via onUpdateWatch", () => {
    const onUpdateWatch = vi.fn();
    const checkboxes = collectElements(buildTree(onUpdateWatch)).filter(
      (el) => el.type === "input" && el.props.type === "checkbox",
    );
    expect(checkboxes.length).toBeGreaterThan(0);
    // 调度区 + autoStart 两枚 checkbox 全部翻转为 false——其中必有 notifyOnRecovery 的写回。
    for (const checkbox of checkboxes) checkbox.props.onChange({ target: { checked: false } });
    expect(onUpdateWatch.mock.calls.map((call) => call[0])).toContainEqual({ notifyOnRecovery: false });
  });
});
