import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TrayPanel } from "../components/TrayPanel";
import { translate, type Translator } from "../lib/i18n";
import { createMockDeployNewApiState } from "../lib/mockDeployNewApi";
import type { SummaryMetrics } from "../lib/models";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

const summary: SummaryMetrics = {
  totalKeys: 5,
  watchedKeys: 3,
  watchedGroups: 5,
  availableKeys: 4,
  usedTokens: 0,
  totalTokens: null,
  usedQuotaUsd: 201,
  totalQuotaUsd: 390,
  remainingUsd: 189,
  connectivity: {
    ok: 3,
    warn: 1,
    fail: 1,
    unknown: 0,
  },
};

describe("TrayPanel actions", () => {
  it("uses the shared danger Button for the app exit action instead of the old panel button", () => {
    const t: Translator = (key) => translate("en", key);
    const out = html(
      createElement(TrayPanel, {
        state: createMockDeployNewApiState(),
        summary,
        logoUrl: "/logo.png",
        t,
        onRefresh: () => {},
        onQuitApp: () => {},
      }),
    );

    expect(out).toContain('class="tray-title-actions"');
    expect(out).toContain('aria-label="refresh"');
    expect(out).toContain('class="tray-refresh-glyph"');
    expect(out).toContain('class="cbtn danger sm"');
    expect(out).toContain(">exit</button>");
    expect(out).not.toContain(">refresh</button>");
    expect(out).not.toContain('class="tray-actions"');
    expect(out).not.toContain(">test</button>");
    expect(out).not.toContain(">pause</button>");
    expect(out).not.toContain(">resume</button>");
    expect(out).not.toContain(">panel</button>");
    expect(out).not.toContain("style=");
  });

  it("shows watched keys with remaining quota and omits the clients section", () => {
    const t: Translator = (key) => translate("en", key);
    const out = html(
      createElement(TrayPanel, {
        state: createMockDeployNewApiState(),
        summary,
        logoUrl: "/logo.png",
        t,
        onRefresh: () => {},
        onQuitApp: () => {},
      }),
    );

    // change 002-watch-retirement · TODO-C4 改名批：key 级托盘段落标题随 overview.watchedKeys 改
    // "quota watch keys"（额度关注语义，与 group 级 "watched groups" 分家）。
    expect(out).toContain("quota watch keys");
    expect(out).toContain("claude-prod-main");
    expect(out).toContain("$45.00");
    expect(out).not.toContain("Claude Code");
    expect(out).not.toContain("Codex");
    expect(out).not.toContain("local apply");
  });

  it("shows watched groups with their latest connectivity attribution", () => {
    const t: Translator = (key) => translate("en", key);
    const state = createMockDeployNewApiState();
    state.groupWatch = {
      "claude-prod": {
        groupId: "claude-prod",
        watched: true,
        probeKeyId: "key_claude_prod_main",
      },
      "openai-proxy": {
        groupId: "openai-proxy",
        watched: true,
        probeKeyId: "key_codex_fast_01",
      },
    };
    state.probeResults = {
      "claude-prod": {
        groupId: "claude-prod",
        probeKeyId: "key_claude_prod_main",
        attribution: "healthy",
        dim1: { valid: true, availableModels: ["claude-3-5-haiku-latest"], latencyMs: 50 },
        dim2: {
          connected: true,
          status: 200,
          latencyMs: 70,
          model: "claude-3-5-haiku-latest",
        },
        checkedAt: "2026-06-04T10:00:00.000Z",
        latencyMs: 120,
        message: "reachable",
      },
      "openai-proxy": {
        groupId: "openai-proxy",
        probeKeyId: "key_codex_fast_01",
        attribution: "group-route-down",
        dim1: { valid: true, availableModels: ["gpt-4.1-mini"], latencyMs: 50 },
        dim2: {
          connected: false,
          status: 503,
          latencyMs: 70,
          model: "gpt-4.1-mini",
        },
        checkedAt: "2026-06-04T10:00:00.000Z",
        latencyMs: 120,
        message: "group route down",
      },
    };

    const out = html(
      createElement(TrayPanel, {
        state,
        summary,
        logoUrl: "/logo.png",
        t,
        onRefresh: () => {},
        onQuitApp: () => {},
      }),
    );

    expect(out).toContain("watched groups");
    expect(out).toContain("claude-prod");
    expect(out).toContain("reachable");
    expect(out).toContain("group route down");
  });

  it("shows watched groups without probe-key subtitles and separates status from latency", () => {
    const t: Translator = (key) => translate("en", key);
    const state = createMockDeployNewApiState();
    state.keys = state.keys.map((key) => ({ ...key, watched: false }));
    state.groupWatch = {
      "claude-prod": {
        groupId: "claude-prod",
        watched: true,
      },
    };
    state.probeResults = {
      "claude-prod": {
        groupId: "claude-prod",
        probeKeyId: "key_claude_prod_main",
        attribution: "healthy",
        dim1: { valid: true, availableModels: ["claude-3-5-haiku-latest"], latencyMs: 50 },
        dim2: {
          connected: true,
          status: 200,
          latencyMs: 70,
          model: "claude-3-5-haiku-latest",
        },
        checkedAt: "2026-06-04T10:00:00.000Z",
        latencyMs: 120,
        message: "reachable",
      },
    };

    const out = html(
      createElement(TrayPanel, {
        state,
        summary,
        logoUrl: "/logo.png",
        t,
        onRefresh: () => {},
        onQuitApp: () => {},
      }),
    );

    expect(out).toContain("claude-prod");
    expect(out).not.toContain("claude-prod-main");
    expect(out).not.toContain(">pending</span>");
    expect(out).toContain('class="tray-group-status green"');
    expect(out).toContain('class="tray-latency"');
    expect(out).toContain(">0.07s</span>");
    expect(out).not.toContain("reachable ·");
  });
});
