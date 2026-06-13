export interface TipEntry {
  id: string;
  category: "naval" | "economics" | "philosophy" | "stoic" | "classic" | "custom";
  zh: string;
  en: string;
  source: string;
  sourceUrl?: string;
}

const DEFAULT_TIPS_CONFIG_URL = "/tips.json";
const BANNED_TIP_PATTERN = /\bAI\b|vibecoding|\bmodel\b|\bprompt\b|模型/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const normalizeCategory = (value: unknown): TipEntry["category"] => {
  if (
    value === "naval" ||
    value === "economics" ||
    value === "philosophy" ||
    value === "stoic" ||
    value === "classic" ||
    value === "custom"
  ) {
    return value;
  }
  return "custom";
};

const rawTipItems = (payload: unknown): unknown[] => {
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload) && Array.isArray(payload.tips)) return payload.tips;
  return [];
};

export const normalizeTips = (payload: unknown): TipEntry[] =>
  rawTipItems(payload).flatMap((item, index) => {
    if (!isRecord(item)) return [];
    const zh = typeof item.zh === "string" ? item.zh.trim() : "";
    const en = typeof item.en === "string" ? item.en.trim() : "";
    const source = typeof item.source === "string" ? item.source.trim() : "";
    const sourceUrl = typeof item.sourceUrl === "string" ? item.sourceUrl.trim() : "";
    if (!zh || !en || !source || BANNED_TIP_PATTERN.test(`${zh} ${en}`)) return [];
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `tip-${index + 1}`;
    return [
      {
        id,
        category: normalizeCategory(item.category),
        zh,
        en,
        source,
        ...(sourceUrl ? { sourceUrl } : {}),
      },
    ];
  });

export const tipsConfigUrl = () => import.meta.env.VITE_TIPS_CONFIG_URL ?? DEFAULT_TIPS_CONFIG_URL;

const withCacheBust = (url: string) => {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${Date.now()}`;
};

export const loadTips = async (
  fetchImpl: typeof fetch = fetch,
  url = tipsConfigUrl(),
): Promise<TipEntry[]> => {
  try {
    const response = await fetchImpl(withCacheBust(url), { cache: "no-store" });
    if (!response.ok) return [];
    return normalizeTips(await response.json());
  } catch {
    return [];
  }
};
