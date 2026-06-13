import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandLink, StatusIcon, WindowControls } from "../components/ui";

/**
 * 主界面+托盘 9 项修正 · UI 原子契约测试（design-handbook 硬约束）。
 *
 * 复用 settingsUi.test.ts 的 node-only 渲染约定（renderToStaticMarkup → 静态 HTML 串），
 * 断言走类名 / 文本 / 属性。核心契约：
 *  - 原子用设计 token 类，**不内联视觉 style**（变体走 prop / class）。
 *  - 状态 **不只靠颜色**：StatusIcon 必带文字标签（铁律7）。
 *  - 窗口控件 / 品牌链接 i18n 文案走入参（无硬编码英文）。
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("StatusIcon (运行/暂停状态原子 — 项9 · 铁律7 状态带文字标签；fix 2026-06-12 呼吸点替代 ▶/⏸ 字形)", () => {
  it("paused → red class + 红呼吸点 + 文字标签（不只靠颜色；▶/⏸ 字形归 PlayPauseButton 动作钮）", () => {
    const out = html(createElement(StatusIcon, { paused: true, label: "已暂停" }));
    expect(out).toContain("sicon red");
    expect(out).toContain("dot red breath");
    // 状态字形退场（动作字形归 PlayPauseButton）。
    expect(out).not.toContain("⏸");
    // 文字标签必现——状态不只靠颜色。
    expect(out).toContain("已暂停");
    // 变体走 class，不走内联 style（不硬编码颜色）。
    expect(out).not.toContain("style=");
  });

  it("running → green class + 绿呼吸点 + 文字标签", () => {
    const out = html(createElement(StatusIcon, { paused: false, label: "运行中" }));
    expect(out).toContain("sicon green");
    expect(out).toContain("dot green breath");
    expect(out).not.toContain("▶");
    expect(out).toContain("运行中");
    expect(out).not.toContain("style=");
  });

  it("tone 由 paused 布尔决定，不会绿/红同现", () => {
    const paused = html(createElement(StatusIcon, { paused: true, label: "x" }));
    expect(paused).toContain("red");
    expect(paused).not.toContain("sicon green");
  });
});

describe("BrandLink (品牌链接原子 — 项8 · 地球+Built with+紫色名)", () => {
  it("渲染为可点击 button + 转动地球(brand-globe) + built 文案 + 紫色名(brand-name)", () => {
    const out = html(
      createElement(BrandLink, { url: "https://deploy-api.com", name: "deploy-api", builtLabel: "构建" }),
    );
    expect(out).toContain('class="brand-link"');
    // 整体可点击：button（不是裸 <a target=_blank>，opener 走外部浏览器）。
    expect(out).toContain("<button");
    expect(out).not.toContain("<a ");
    // 蓝色转动地球 icon（class 携带动效 + token 色，svg 用 currentColor）。
    expect(out).toContain("brand-globe");
    expect(out).toContain("<svg");
    expect(out).toContain("currentColor");
    // "构建" 走 i18n 入参；deploy-api 名走紫色 class。
    expect(out).toContain("构建");
    expect(out).toContain("brand-name");
    expect(out).toContain("deploy-api");
    // 颜色/动效全在 CSS class，不内联 style。
    expect(out).not.toContain("style=");
  });

  it("built 文案随 locale 入参（EN: Built with）", () => {
    const out = html(
      createElement(BrandLink, { url: "https://deploy-api.com", name: "deploy-api", builtLabel: "Built with" }),
    );
    expect(out).toContain("Built with");
  });
});

describe("WindowControls (无边框窗口控件原子 — 项9 · i18n title 替换硬编码)", () => {
  it("渲染最小化 + 关闭按钮，title 走 i18n 入参（非硬编码英文）", () => {
    const out = html(
      createElement(WindowControls, {
        onMinimize: () => {},
        onClose: () => {},
        minimizeLabel: "最小化",
        closeLabel: "关闭",
      }),
    );
    expect(out).toContain("window-controls");
    expect(out).toContain('title="最小化"');
    expect(out).toContain('title="关闭"');
    // close 变体走 class（hover 红），不内联 style。
    expect(out).toContain("winbtn close");
    expect(out).not.toContain("style=");
    // 拖动区不吞控件点击：控件容器标记 data-terminal-control（被 drag 排除）。
    expect(out).toContain('data-terminal-control="true"');
  });
});
