import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import type { Locale } from "../lib/i18n";
import type { TipEntry } from "../lib/tips";

export const TIP_CLICK_EFFECTS = ["pacman", "split", "push", "bolt"] as const;
export type TipClickEffect = (typeof TIP_CLICK_EFFECTS)[number];

export const TIP_TICK_MS = 15_000;
export const TIP_EFFECT_MS = 1_800;
export const TIP_SINGLE_CLICK_DELAY_MS = 360;

const randomIndex = (length: number) => Math.floor(Math.random() * length);

const nextIndex = (length: number, current: number) => {
  if (length <= 1) return 0;
  let next = randomIndex(length);
  if (next === current) next = (next + 1) % length;
  return next;
};

const splitText = (value: string): [string, string] => {
  const chars = Array.from(value);
  const mid = Math.ceil(chars.length / 2);
  return [chars.slice(0, mid).join(""), chars.slice(mid).join("")];
};

function TipLine({ text, split }: { text: string; split: boolean }) {
  if (!split) return <span>{text}</span>;
  const [left, right] = splitText(text);
  return (
    <span className="tip-split-line">
      <span className="tip-half left">{left}</span>
      <span className="tip-half right">{right}</span>
    </span>
  );
}

export function TipTicker({ tips, locale }: { tips: TipEntry[]; locale: Locale }) {
  const [index, setIndex] = useState(0);
  const [effect, setEffect] = useState<TipClickEffect | null>(null);
  const [hidden, setHidden] = useState(false);
  const tickerRef = useRef<HTMLButtonElement>(null);
  const copyRef = useRef<HTMLSpanElement>(null);
  const clickTimerRef = useRef<number | null>(null);
  const effectTimerRef = useRef<number | null>(null);
  const hasTips = tips.length > 0;
  const tip = tips[index % Math.max(tips.length, 1)];
  const primary = locale === "zh" ? tip?.zh : tip?.en;
  const categoryLabel = useMemo(() => (tip?.category === "custom" ? "QUOTE" : (tip?.category.toUpperCase() ?? "QUOTE")), [tip]);

  const clearClickTimer = () => {
    if (clickTimerRef.current === null) return;
    window.clearTimeout(clickTimerRef.current);
    clickTimerRef.current = null;
  };

  const clearEffectTimer = () => {
    if (effectTimerRef.current === null) return;
    window.clearTimeout(effectTimerRef.current);
    effectTimerRef.current = null;
  };

  useEffect(() => {
    if (!hasTips) return undefined;
    const timer = window.setInterval(() => {
      setIndex((current) => nextIndex(tips.length, current));
    }, TIP_TICK_MS);
    return () => window.clearInterval(timer);
  }, [hasTips, tips.length]);

  useEffect(() => {
    return () => {
      clearClickTimer();
      clearEffectTimer();
    };
  }, []);

  if (!hasTips || !tip || !primary) return null;

  const displayText = tip.source ? `${primary} · ${tip.source}` : primary;

  const syncEffectMetrics = () => {
    const tickerElement = tickerRef.current;
    const copyElement = copyRef.current;
    if (!tickerElement || !copyElement) return;

    const tickerRect = tickerElement.getBoundingClientRect();
    const copyRect = copyElement.getBoundingClientRect();
    const copyLeft = Math.max(0, Math.round(copyRect.left - tickerRect.left));
    const copyWidth = Math.max(24, Math.round(Math.min(copyRect.width, tickerRect.width - copyLeft)));
    const copyCenter = copyLeft + Math.round(copyWidth / 2);
    const splitDistance = Math.round(Math.min(180, Math.max(32, copyWidth * 0.32)));
    const boltGap = Math.round(Math.min(42, Math.max(16, copyWidth * 0.12)));
    const pushDistance = copyWidth + 38;

    tickerElement.style.setProperty("--tip-copy-left", `${copyLeft}px`);
    tickerElement.style.setProperty("--tip-copy-width", `${copyWidth}px`);
    tickerElement.style.setProperty("--tip-copy-center", `${copyCenter}px`);
    tickerElement.style.setProperty("--tip-pacman-travel", `${copyWidth + 30}px`);
    tickerElement.style.setProperty("--tip-push-distance-neg", `-${pushDistance}px`);
    tickerElement.style.setProperty("--tip-split-distance", `${splitDistance}px`);
    tickerElement.style.setProperty("--tip-split-distance-neg", `-${splitDistance}px`);
    tickerElement.style.setProperty("--tip-bolt-gap", `${boltGap}px`);
    tickerElement.style.setProperty("--tip-bolt-gap-neg", `-${boltGap}px`);
  };

  const playEffect = () => {
    clearEffectTimer();
    syncEffectMetrics();
    const nextEffect = TIP_CLICK_EFFECTS[randomIndex(TIP_CLICK_EFFECTS.length)];
    setEffect(nextEffect);
    effectTimerRef.current = window.setTimeout(() => {
      effectTimerRef.current = null;
      setEffect(null);
      setIndex((current) => nextIndex(tips.length, current));
    }, TIP_EFFECT_MS);
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (hidden) return;
    clearClickTimer();
    if (event.detail > 1) return;
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      playEffect();
    }, TIP_SINGLE_CLICK_DELAY_MS);
  };

  const handleDoubleClick = () => {
    clearClickTimer();
    clearEffectTimer();
    setEffect(null);
    setHidden((current) => !current);
  };

  const titleText = hidden
    ? locale === "zh"
      ? "双击显示名句"
      : "Double-click to show quote"
    : locale === "zh"
      ? "点击换一条，双击隐藏"
      : "Click for another quote; double-click to hide";

  return (
    <button
      aria-label={titleText}
      aria-pressed={hidden}
      className={`tip-ticker${hidden ? " is-hidden" : ""}${effect ? ` fx-${effect}` : ""}`}
      data-effect={effect ?? undefined}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      ref={tickerRef}
      title={titleText}
      type="button"
    >
      <span className="tip-tag">{hidden ? "QUOTE" : categoryLabel}</span>
      {hidden ? (
        <span className="tip-hidden-mark" aria-hidden="true" />
      ) : (
        <span className="tip-copy" key={`${tip.id}-${effect ?? "idle"}`} ref={copyRef}>
          <span className="tip-line primary">
            <TipLine text={displayText} split={effect === "split" || effect === "bolt"} />
          </span>
        </span>
      )}
      <span className="tip-pixel-effect" aria-hidden="true" />
    </button>
  );
}
