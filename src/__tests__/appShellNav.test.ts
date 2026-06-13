import { describe, expect, it, vi } from "vitest";

// 防御性：App 模块图谱含 Tauri 桥（动态 import 为主），单测绝不触真实 invoke / OS keychain。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

import { pages } from "../App";

/**
 * 编号导航契约。
 *
 * 契约：客户端注入入口隐藏后，主导航恰为五页 概览/密钥/分组/日志/设置（数字键 1–5）；
 * logs 紧随 groups 之后键位 4、设置键位 5。`PageId` 类型含 "logs"、无 "watch"/"clients"
 * 由 tsc 守卫（编译期契约）。
 */
describe("编号导航五页（客户端注入入口隐藏）", () => {
  it("nav is exactly overview/keys/groups/logs/settings with keys 1–5 (logs=4, settings=5)", () => {
    expect(pages.map((page) => page.id)).toEqual([
      "overview",
      "keys",
      "groups",
      "logs",
      "settings",
    ]);
    expect(pages.map((page) => page.key)).toEqual(["1", "2", "3", "4", "5"]);
    expect(pages.find((page) => page.id === "logs")?.key).toBe("4");
    expect(pages.find((page) => page.id === "settings")?.key).toBe("5");
  });

  it("logs page sits immediately after groups and uses the nav.logs label key", () => {
    const groupsIndex = pages.findIndex((page) => page.id === "groups");
    expect(pages[groupsIndex + 1]?.id).toBe("logs");
    expect(pages.find((page) => page.id === "logs")?.labelKey).toBe("nav.logs");
  });

  it("clients page stays hidden from the main navigation", () => {
    expect(pages.some((page) => (page.id as string) === "clients")).toBe(false);
    expect(pages.some((page) => (page.labelKey as string) === "nav.clients")).toBe(false);
  });

  it("watch page stays fully retired (历史契约不回潮)", () => {
    expect(pages.some((page) => (page.id as string) === "watch")).toBe(false);
    // 死键 nav.watch 不再被任何导航项引用。
    expect(pages.some((page) => (page.labelKey as string) === "nav.watch")).toBe(false);
  });
});
