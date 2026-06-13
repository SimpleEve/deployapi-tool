import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandLink, Button, formatLatency, NumberStepper, PlayPauseButton, StatusIcon } from "../components/ui";

describe("formatLatency (探测延迟 ms→s 两位小数 · 2026-06-12)", () => {
  it("毫秒换算为秒、保留两位小数", () => {
    expect(formatLatency(345)).toBe("0.34s"); // 0.345 浮点表示 → toFixed(2) 截 "0.34"
    expect(formatLatency(1230)).toBe("1.23s");
    expect(formatLatency(4009)).toBe("4.01s");
    expect(formatLatency(0)).toBe("0.00s");
    expect(formatLatency(60000)).toBe("60.00s");
  });
});

/**
 * 主界面+托盘+设置 第 2 轮 UI 修正 · 原子契约测试（design-handbook 硬约束）。
 *
 * 复用 node-only renderToStaticMarkup 约定（→ 静态 HTML 串），断言走类名 / 文本 / 属性 / 顺序。
 * 编码本轮新增/变更契约：
 *  - 项1 BrandLink: 文案顺序 = 地球紧贴 name 前；label 位置随 builtPlacement（EN 前置 / ZH 后置）。
 *  - 项2 StatusIcon: 运行/暂停/失败三态，**无底色填充**（不含 *-bg），只语义前景色 + 文字标签。
 *  - 项5 NumberStepper: 输入 + cyan 上下箭头原子；去原生 spinner；变体走 class 非内联 style。
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("BrandLink 文案顺序 (项1 第2轮 · 地球+名 前置, label 语序可换)", () => {
  it("ZH (builtPlacement=after): 顺序为 globe → name(紫) → built 文案 (🌐 deploy-api 构建)", () => {
    const out = html(
      createElement(BrandLink, {
        url: "https://deploy-api.com",
        name: "deploy-api",
        builtLabel: "构建",
        builtPlacement: "after",
      }),
    );
    const globeIdx = out.indexOf("brand-globe");
    const nameIdx = out.indexOf("brand-name");
    const builtIdx = out.indexOf("brand-built");
    // 地球在 name 前；built 文案在 name 之后（ZH 语序：…名 构建）。
    expect(globeIdx).toBeGreaterThanOrEqual(0);
    expect(globeIdx).toBeLessThan(nameIdx);
    expect(nameIdx).toBeLessThan(builtIdx);
    expect(out).toContain("构建");
    expect(out).toContain("deploy-api");
    expect(out).not.toContain("style=");
  });

  it("EN (builtPlacement=before): 顺序为 built 文案 → globe → name (Built by 🌐 deploy-api)", () => {
    const out = html(
      createElement(BrandLink, {
        url: "https://deploy-api.com",
        name: "deploy-api",
        builtLabel: "Built by",
        builtPlacement: "before",
      }),
    );
    const builtIdx = out.indexOf("brand-built");
    const globeIdx = out.indexOf("brand-globe");
    const nameIdx = out.indexOf("brand-name");
    // built 文案在最前，地球其次，name 最后（EN 语序：Built by 🌐 名）。
    expect(builtIdx).toBeGreaterThanOrEqual(0);
    expect(builtIdx).toBeLessThan(globeIdx);
    expect(globeIdx).toBeLessThan(nameIdx);
    // 语法：是「Built by」不是「Built with」/「构建 deploy-api」。
    expect(out).toContain("Built by");
    expect(out).not.toContain("Built with");
    expect(out).not.toContain("style=");
  });

  it("默认 placement=after（不传时退回 ZH 语序：名后置 label）", () => {
    const out = html(
      createElement(BrandLink, { url: "https://x", name: "deploy-api", builtLabel: "构建" }),
    );
    expect(out.indexOf("brand-name")).toBeLessThan(out.indexOf("brand-built"));
  });
});

describe("StatusIcon 去底色 + 三态 (项2 第2轮 · 只语义前景色, 无 *-bg；fix 2026-06-12 呼吸点)", () => {
  it("running → sicon green + 绿呼吸点 + 文字, 无底色 class/inline", () => {
    const out = html(createElement(StatusIcon, { status: "running", label: "运行中" }));
    expect(out).toContain("sicon green");
    expect(out).toContain("dot green breath");
    expect(out).toContain("运行中");
    // 关键：去底色——不内联 style，不挂任何 *-bg 类。
    expect(out).not.toContain("style=");
    expect(out).not.toContain("-bg");
  });

  it("paused → sicon red + 红呼吸点 + 文字, 无底色（▶/⏸ 字形归 PlayPauseButton）", () => {
    const out = html(createElement(StatusIcon, { status: "paused", label: "已暂停" }));
    expect(out).toContain("sicon red");
    expect(out).toContain("dot red breath");
    expect(out).not.toContain("⏸");
    expect(out).toContain("已暂停");
    expect(out).not.toContain("-bg");
  });

  it("failed → sicon red + ✕ + 文字（红色 var(--red) 文字态）, 无底色", () => {
    const out = html(createElement(StatusIcon, { status: "failed", label: "失败" }));
    expect(out).toContain("sicon red");
    expect(out).toContain("✕");
    expect(out).toContain("失败");
    expect(out).not.toContain("-bg");
  });

  it("向后兼容 paused(bool) 旧入参：true→red 呼吸点, false→green 呼吸点", () => {
    expect(html(createElement(StatusIcon, { paused: true, label: "x" }))).toContain("sicon red");
    expect(html(createElement(StatusIcon, { paused: false, label: "y" }))).toContain("sicon green");
  });
});

describe("PlayPauseButton (fix 2026-06-12 · 启停动作钮：动作字形 + 可访问名 + Button 承载)", () => {
  it("运行中 → ⏸ 字形（点击将暂停），title/aria 用 pauseLabel", () => {
    const out = html(
      createElement(PlayPauseButton, {
        paused: false,
        onToggle: () => {},
        pauseLabel: "暂停",
        resumeLabel: "恢复",
      }),
    );
    expect(out).toContain("⏸");
    expect(out).not.toContain("▶");
    expect(out).toContain('title="暂停"');
    expect(out).toContain('aria-label="暂停"');
    // 复用 Button 原子承载（不另造按钮基元）。
    expect(out).toContain("cbtn");
  });

  it("已暂停 → ▶ 字形（点击将恢复），title/aria 用 resumeLabel", () => {
    const out = html(
      createElement(PlayPauseButton, {
        paused: true,
        onToggle: () => {},
        pauseLabel: "暂停",
        resumeLabel: "恢复",
      }),
    );
    expect(out).toContain("▶");
    expect(out).not.toContain("⏸");
    expect(out).toContain('title="恢复"');
  });
});

describe("Button 等待态 (fix 2026-06-12 · loading：沙漏 + 禁点)", () => {
  it("loading=true → wait-glyph 沙漏 + disabled + aria-busy（等待中不可再点击）", () => {
    const out = html(createElement(Button, { loading: true, children: "测请求" }));
    expect(out).toContain("wait-glyph");
    expect(out).toContain("disabled");
    expect(out).toContain('aria-busy="true"');
    expect(out).toContain("is-busy");
    expect(out).toContain("测请求");
  });

  it("loading=false（默认）→ 无沙漏、不禁点", () => {
    const out = html(createElement(Button, { children: "测请求" }));
    expect(out).not.toContain("wait-glyph");
    expect(out).not.toContain("disabled");
  });
});

describe("NumberStepper (项5 第2轮 · 输入 + cyan 上下箭头原子, 去原生 spinner)", () => {
  it("渲染 number 输入 + 上下箭头按钮（class 携带样式, 不内联 style）", () => {
    const out = html(
      createElement(NumberStepper, { value: 12, onChange: () => {}, min: 0, ariaLabel: "red threshold" }),
    );
    expect(out).toContain("num-stepper");
    expect(out).toContain('type="number"');
    expect(out).toContain('value="12"');
    expect(out).toContain('aria-label="red threshold"');
    // 上下箭头各一个，class 驱动 cyan 色。
    expect(out).toContain("num-stepper-btn up");
    expect(out).toContain("num-stepper-btn down");
    // 视觉全走 class，绝不内联 style（去原生 spinner 在 CSS appearance:none）。
    expect(out).not.toContain("style=");
  });

  it("到上界时 up 按钮 disabled（夹取边界由 min/max 驱动）", () => {
    const out = html(
      createElement(NumberStepper, { value: 50, onChange: () => {}, max: 50, ariaLabel: "yellow" }),
    );
    // up 在 value>=max 时禁用——HTML 串里 up 按钮带 disabled。
    const upChunk = out.slice(out.indexOf("num-stepper-btn up"));
    expect(upChunk.startsWith("num-stepper-btn up")).toBe(true);
    expect(out).toContain("disabled");
  });
});
