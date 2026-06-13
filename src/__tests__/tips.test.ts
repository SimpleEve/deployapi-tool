import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  TIP_CLICK_EFFECTS,
  TIP_EFFECT_MS,
  TIP_SINGLE_CLICK_DELAY_MS,
  TIP_TICK_MS,
  TipTicker,
} from "../components/TipTicker";
import { loadTips, normalizeTips, type TipEntry } from "../lib/tips";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

const readBundledTips = () =>
  normalizeTips(JSON.parse(readFileSync(resolve(process.cwd(), "public/tips.json"), "utf8")));

const fetchJson = (payload: unknown, ok = true) =>
  vi.fn(async () => ({
    ok,
    json: async () => payload,
  })) as unknown as typeof fetch;

describe("tips config", () => {
  it("ships 100 sourced bilingual quotes with no AI category", () => {
    const tips = readBundledTips();
    const ids = new Set<string>();
    const categories = new Set<TipEntry["category"]>();

    expect(tips).toHaveLength(100);

    for (const tip of tips) {
      ids.add(tip.id);
      categories.add(tip.category);
      expect(tip.category).not.toBe("custom");
      expect(tip.zh).toBeTruthy();
      expect(tip.en).toBeTruthy();
      expect(tip.source).toBeTruthy();
      expect(tip.sourceUrl).toMatch(/^https:\/\//);
      expect(tip.zh).not.toMatch(/\bAI\b|vibecoding|模型|\bprompt\b/i);
      expect(tip.en).not.toMatch(/\bAI\b|vibecoding|\bmodel\b|\bprompt\b/i);
    }

    expect(ids.size).toBe(100);
    expect(categories).toEqual(new Set(["naval", "stoic", "philosophy", "classic", "economics"]));
  });

  it("normalizes object or array configs and keeps optional source metadata", () => {
    expect(
      normalizeTips({
        tips: [
          {
            zh: "  知足者富  ",
            en: "  Contentment is wealth.  ",
            source: "  Laozi, Tao Te Ching  ",
            sourceUrl: "  https://example.com/tao  ",
            category: "classic",
          },
          { id: "econ-1", zh: "破坏不是利润。", en: "Destruction is not profit.", source: "Bastiat", category: "economics" },
          { id: "empty", zh: "", en: "Skip me", category: "philosophy" },
          { id: "legacy-ai", zh: "让 AI 写提示词", en: "Ask AI for prompts.", source: "Old local config", category: "ai" },
          { id: "no-source", zh: "没有出处。", en: "No source.", category: "classic" },
        ],
      }),
    ).toEqual([
      {
        id: "tip-1",
        category: "classic",
        zh: "知足者富",
        en: "Contentment is wealth.",
        source: "Laozi, Tao Te Ching",
        sourceUrl: "https://example.com/tao",
      },
      { id: "econ-1", category: "economics", zh: "破坏不是利润。", en: "Destruction is not profit.", source: "Bastiat" },
    ]);

    expect(
      normalizeTips([{ id: "custom-1", zh: "自省。", en: "Reflect.", source: "Local note", category: "unknown" }]),
    ).toEqual([{ id: "custom-1", category: "custom", zh: "自省。", en: "Reflect.", source: "Local note" }]);
  });

  it("returns no tips when the config is missing or empty", async () => {
    await expect(loadTips(fetchJson({ tips: [] }), "/tips.json")).resolves.toEqual([]);
    await expect(loadTips(fetchJson({ tips: [{ zh: "旧配置", en: "Old config" }] }), "/tips.json")).resolves.toEqual([]);
    await expect(loadTips(fetchJson({ error: "not found" }, false), "/missing.json")).resolves.toEqual([]);
  });

  it("cache-busts the config URL to avoid stale public assets", async () => {
    const fetchMock = fetchJson({ tips: [{ zh: "知足者富。", en: "Contentment is wealth.", source: "Laozi" }] });

    await loadTips(fetchMock, "/tips.json");

    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/^\/tips\.json\?v=\d+$/), { cache: "no-store" });
  });
});

describe("TipTicker", () => {
  const sample: TipEntry = {
    id: "sample",
    category: "stoic",
    zh: "扰乱人的不是事，而是判断。",
    en: "Judgment, not events, disturbs us.",
    source: "Epictetus, Enchiridion",
    sourceUrl: "https://classics.mit.edu/Epictetus/epicench.html",
  };

  it("renders nothing when tips are empty", () => {
    expect(html(createElement(TipTicker, { tips: [], locale: "zh" }))).toBe("");
  });

  it("renders one localized line with attribution", () => {
    const markup = html(createElement(TipTicker, { tips: [sample], locale: "zh" }));

    expect(markup).toContain("tip-ticker");
    expect(markup).toContain("STOIC");
    expect(markup).toContain(`${sample.zh} · ${sample.source}`);
    expect(markup).not.toContain(sample.en);
    expect(markup).not.toContain(" / ");
    expect(markup).not.toContain("tip-line secondary");
  });

  it("uses the current non-Chinese locale instead of showing both languages", () => {
    const markup = html(createElement(TipTicker, { tips: [sample], locale: "en" }));

    expect(markup).toContain(`${sample.en} · ${sample.source}`);
    expect(markup).not.toContain(sample.zh);
    expect(markup).not.toContain(" / ");
    expect(markup).not.toContain("tip-line secondary");
  });

  it("exposes the double-click hide affordance while defaulting to visible", () => {
    const markup = html(createElement(TipTicker, { tips: [sample], locale: "en" }));

    expect(markup).toContain('aria-pressed="false"');
    expect(markup).toContain("Click for another quote; double-click to hide");
    expect(markup).toContain("tip-copy");
    expect(markup).not.toContain("is-hidden");
  });

  it("uses the slower ticker and effect pacing", () => {
    expect(TIP_TICK_MS).toBeGreaterThanOrEqual(15_000);
    expect(TIP_EFFECT_MS).toBeGreaterThanOrEqual(1_800);
    expect(TIP_SINGLE_CLICK_DELAY_MS).toBeLessThan(TIP_EFFECT_MS);
  });

  it("registers the intended click effect set", () => {
    expect([...TIP_CLICK_EFFECTS]).toEqual(["pacman", "split", "push", "bolt"]);
  });
});
