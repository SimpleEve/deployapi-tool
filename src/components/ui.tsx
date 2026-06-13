import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  GroupConnectivityStatus,
  HealthStatus,
  KeyValidityStatus,
  QuotaThresholds,
} from "../lib/models";
import { isTauriRuntime } from "../lib/runtime";

export type HealthTone = "green" | "amber" | "red" | "cyan";

export interface TerminalSelectOption {
  value: string;
  label: string;
}

type ClickHandler = () => void | Promise<unknown>;

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" &&
  value !== null &&
  "then" in value &&
  typeof (value as { then?: unknown }).then === "function";

function useClickFeedback(durationMs = 520) {
  const [clicked, setClicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return {
    busy,
    clicked,
    flash: () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      setClicked(true);
      timerRef.current = setTimeout(() => setClicked(false), durationMs);
    },
    run: (handler?: ClickHandler) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      setClicked(true);
      timerRef.current = setTimeout(() => setClicked(false), durationMs);
      try {
        const result = handler?.();
        if (isPromiseLike(result)) {
          setBusy(true);
          void Promise.resolve(result).finally(() => setBusy(false));
        }
      } catch (error) {
        setBusy(false);
        throw error;
      }
    },
  };
}

/**
 * 在外部系统浏览器打开 URL（不在 webview 内导航）。
 * Tauri 运行时走 opener 插件；非 Tauri（浏览器/测试）回退到 window.open。
 */
export async function openExternal(url: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await openUrl(url);
      return;
    } catch (error) {
      console.warn("opener plugin unavailable, falling back to window.open", error);
    }
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export function Dot({ tone, breathing = false }: { tone: HealthTone; breathing?: boolean }) {
  return <span className={`dot ${tone}${breathing ? " breath" : ""}`} aria-hidden="true" />;
}

/**
 * 等待沙漏图标原子（按钮 / 行内等待态统一图标；fix 2026-06-12 全局按钮等待效果）。
 * 内联 SVG（currentColor 着色随宿主 tone），CSS `hourglass-flip` 关键帧做「来回倒」翻转动画。
 * 纯装饰（aria-hidden）——等待语义由宿主（Button disabled / title）表达。
 */
export function WaitGlyph() {
  return (
    <span className="wait-glyph" aria-hidden="true">
      <svg viewBox="0 0 10 12" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round">
        <path d="M2 1.5h6L5.4 6 8 10.5H2L4.6 6 2 1.5z" />
      </svg>
    </span>
  );
}

/**
 * 运行调度状态图标原子（运行 / 暂停 / 失败）。状态点 + 文字标签（状态不只靠颜色）。
 * running → 绿点呼吸；paused → 红点呼吸（fix 2026-06-12：弃 ▶/⏸ 字形，改呼吸点——
 * 播放/暂停字形归 `PlayPauseButton` 动作钮，状态与动作视觉分家）；failed → ✕（红，保留字形）。
 * **无底色填充**——只用语义前景色着点 + 文字（与 key 有效性 StatusBadge 药丸语义区分）。
 *
 * 兼容旧 API：传 `paused`(bool) 仍可用（true→暂停 / false→运行）；
 * 新增 `status` 三态优先（"running" | "paused" | "failed"），同时传时以 `status` 为准。
 */
export function StatusIcon({
  paused,
  status,
  label,
}: {
  paused?: boolean;
  status?: "running" | "paused" | "failed";
  label: string;
}) {
  const resolved: "running" | "paused" | "failed" =
    status ?? (paused ? "paused" : "running");
  const tone: HealthTone =
    resolved === "failed" ? "red" : resolved === "paused" ? "red" : "green";
  return (
    <span className={`sicon ${tone}`}>
      {resolved === "failed" ? (
        <span className="sicon-glyph" aria-hidden="true">
          ✕
        </span>
      ) : (
        <Dot tone={tone} breathing />
      )}
      {label}
    </span>
  );
}

/**
 * 播放/暂停图标动作钮原子（fix 2026-06-12，调度启停切换的统一动作钮）。
 * 运行中显 ⏸（点击暂停）/ 已暂停显 ▶（点击恢复）——动作字形表「点了会发生什么」。
 * 复用 `Button` 原子（sm 变体）承载边框/悬停/点按反馈；图标-only，可访问名经 `ariaLabel` 必传，
 * 状态文字由旁邻 `StatusIcon` 标签承担（组合使用，不只靠颜色/图标）。
 */
export function PlayPauseButton({
  paused,
  onToggle,
  pauseLabel,
  resumeLabel,
}: {
  paused: boolean;
  onToggle: () => void | Promise<unknown>;
  /** 运行中（将执行「暂停」）时的可访问名/提示。 */
  pauseLabel: string;
  /** 已暂停（将执行「恢复」）时的可访问名/提示。 */
  resumeLabel: string;
}) {
  const actionLabel = paused ? resumeLabel : pauseLabel;
  return (
    <Button size="sm" onClick={onToggle} title={actionLabel} ariaLabel={actionLabel}>
      <span className="pp-glyph" aria-hidden="true">
        {paused ? "▶" : "⏸"}
      </span>
    </Button>
  );
}

/**
 * 品牌链接原子（广告入口）：蓝色转动地球 icon + 链接名(紫色 mag) + "构建/Built by"(i18n)。
 * 语义=「由 <name> 这个网站构建」。**地球永远紧贴 name 前**（name 是被强调的主体）。
 * 文案位置随语言：
 *   - ZH（`builtPlacement="after"`）= 「🌐 deploy-api 构建」（label 在 name 之后）
 *   - EN（`builtPlacement="before"`）= 「Built by 🌐 deploy-api」（label 在最前）
 * 整体可点击 → opener 打开外部浏览器（不在 webview 内导航）。
 * 主界面尾部 + 托盘 footer + 设置页官方链接 三处一致复用。
 */
export function BrandLink({
  url,
  name,
  builtLabel,
  builtPlacement = "after",
  title,
}: {
  url: string;
  name: string;
  builtLabel: string;
  /** label 相对 globe+name 的位置：after=名后（ZH 语序）/ before=名前（EN 语序）。默认 after。 */
  builtPlacement?: "before" | "after";
  title?: string;
}) {
  const built = <span className="brand-built">{builtLabel}</span>;
  const globeAndName = (
    <>
      <span className="brand-globe" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2">
          <circle cx="8" cy="8" r="6.4" />
          <ellipse cx="8" cy="8" rx="2.7" ry="6.4" />
          <line x1="1.6" y1="8" x2="14.4" y2="8" />
          <line x1="2.7" y1="4.6" x2="13.3" y2="4.6" />
          <line x1="2.7" y1="11.4" x2="13.3" y2="11.4" />
        </svg>
      </span>
      <span className="brand-name">{name}</span>
    </>
  );
  return (
    <button
      className="brand-link"
      onClick={() => void openExternal(url)}
      title={title ?? url}
      type="button"
    >
      {builtPlacement === "before" ? (
        <>
          {built}
          {globeAndName}
        </>
      ) : (
        <>
          {globeAndName}
          {built}
        </>
      )}
    </button>
  );
}

/**
 * 无边框窗口控件原子（最小化 / 关闭）。title 走 i18n（调用方传入）。
 * close 变体 hover 红色（.winbtn.close）。
 */
export function WindowControls({
  onMinimize,
  onClose,
  minimizeLabel,
  closeLabel,
}: {
  onMinimize: () => void;
  onClose: () => void;
  minimizeLabel: string;
  closeLabel: string;
}) {
  return (
    <div className="window-controls" data-terminal-control="true">
      <button className="winbtn" onClick={onMinimize} title={minimizeLabel} type="button">
        _
      </button>
      <button className="winbtn close" onClick={onClose} title={closeLabel} type="button">
        x
      </button>
    </div>
  );
}

export function SectionHeader({
  title,
  children,
  tag,
}: {
  title: string;
  children?: ReactNode;
  /** 右侧标签：字符串或节点（如内嵌 StatusIcon 原子）。 */
  tag?: ReactNode;
}) {
  return (
    <div className="sect">
      <b>{title}</b>
      {children ? <span>{children}</span> : null}
      <div className="line" />
      {tag ? <span className="tag">{tag}</span> : null}
    </div>
  );
}

export function StatusBadge({ tone, label }: { tone: HealthTone; label: string }) {
  return (
    <span className={`stt ${tone}-t`}>
      <Dot tone={tone} />
      {label}
    </span>
  );
}

/**
 * 受控图标开关原子（app-shell change 001-group-watch-ui · TODO-G1）。
 * 一个原子两变体（**变体走 prop，禁止内联 style 改外观**），状态带文字标签（**不只靠颜色**，design-handbook §0 第 7 条 / §6 红线）：
 *   - `variant="star"`：★（active=已关注）/ ☆（!active=未关注）字形；active 着 `--amber`（与 KeyTable `.star.on` 同语言）。
 *   - `variant="power"`：⏻（active=启用）/ ⭘（!active=停用）字形；active 着 `--cyan`、inactive 着 `--dim-2`。
 * 只用 token 着色（`.icon-toggle` 变体类驱动，零硬编码色）；暗 / 亮双主题经 token 自动跟随。
 * 受控（无内部 state）：点击调 `onToggle`；`ariaLabel` 落可访问名、`aria-pressed` 暴露开关态。
 */
export function IconToggle({
  active,
  onToggle,
  ariaLabel,
  variant,
  label,
}: {
  active: boolean;
  onToggle: () => void;
  ariaLabel: string;
  variant: "star" | "power";
  label: string;
}) {
  const glyph = variant === "star" ? (active ? "★" : "☆") : active ? "⏻" : "⭘";
  const clickFeedback = useClickFeedback();
  const iconClass = [
    "icon-toggle",
    variant,
    active ? "on" : "",
    clickFeedback.clicked ? "is-clicked" : "",
    clickFeedback.busy ? "is-busy" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      aria-label={ariaLabel}
      aria-pressed={active}
      className={iconClass}
      onClick={() => clickFeedback.run(onToggle)}
      title={ariaLabel}
      type="button"
    >
      <span className="icon-toggle-glyph" aria-hidden="true">
        {glyph}
      </span>
      {label}
    </button>
  );
}

export function Button({
  children,
  onClick,
  variant = "plain",
  size = "md",
  title,
  disabled = false,
  loading = false,
  ariaLabel,
}: {
  children: ReactNode;
  onClick?: ClickHandler;
  variant?: "plain" | "go" | "danger";
  size?: "md" | "sm";
  title?: string;
  disabled?: boolean;
  /**
   * 外控等待态（fix 2026-06-12 全局按钮等待效果）。onClick 返回 Promise 时内部 busy 自动接管——
   * 仅当调用方自管异步流程（不经 onClick 返回 Promise）才需要传。等待中：沙漏图标 + 禁点。
   */
  loading?: boolean;
  /** 可访问名（图标-only 按钮必传；有文字 children 时可省略）。 */
  ariaLabel?: string;
}) {
  const clickFeedback = useClickFeedback();
  // 等待中 = 外控 loading 或 onClick Promise 在途：显示沙漏 + 禁点（不可重复触发）。
  const waiting = loading || clickFeedback.busy;
  const buttonClass = [
    "cbtn",
    variant,
    size === "sm" ? "sm" : "",
    clickFeedback.clicked ? "is-clicked" : "",
    waiting ? "is-busy" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      aria-busy={waiting || undefined}
      aria-label={ariaLabel}
      className={buttonClass}
      disabled={disabled || waiting}
      onClick={() => clickFeedback.run(onClick)}
      title={title}
      type="button"
    >
      {waiting ? <WaitGlyph /> : null}
      {children}
    </button>
  );
}

export function Panel({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="panel settings-panel">
      <div className="ph">
        <b>{title}</b>
        {hint ? <span className="r">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}

export function Field({
  label,
  value,
  onChange,
  type = "text",
  placeholder,
  error,
  ariaLabel,
  autoComplete,
  onBlur,
  disabled = false,
  id,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: "text" | "password";
  placeholder?: string;
  error?: string;
  ariaLabel?: string;
  autoComplete?: string;
  onBlur?: () => void;
  disabled?: boolean;
  id?: string;
}) {
  const errorId = error && id ? `${id}-error` : undefined;
  return (
    <label className="field" htmlFor={id}>
      <span>{label}</span>
      <input
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        aria-label={ariaLabel}
        autoComplete={autoComplete}
        disabled={disabled}
        id={id}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        type={type}
        value={value}
      />
      {error ? (
        <span className="field-error" id={errorId} role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}

export function ReadonlyField({
  label,
  value,
  masked = false,
}: {
  label: string;
  /** masked=true 时调用方传入打码占位串（**绝非明文**）；本组件只读渲染、不接受用户编辑。 */
  value: string;
  masked?: boolean;
}) {
  return (
    <div className="field">
      <span>{label}</span>
      <output className={`readonly-value${masked ? " masked" : ""}`}>{value}</output>
    </div>
  );
}

export function TerminalSelect({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
  menuRows,
}: {
  value: string;
  options: TerminalSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
  /**
   * 定高变体：菜单最多显示约 `menuRows` 项，超出内部滚动（滚动条复用全局统一样式）。
   * 不传 = 不限高（沿用 .tselect-menu 默认 max-height）。
   */
  menuRows?: number;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];

  // 浮层定位：菜单 position:fixed，脱离 .table-wrap/.panel 的 overflow 裁剪，覆盖下方内容。
  // 锚到 trigger 的视口 rect（left/top/width 为运行时计算的布局数据，非视觉样式）。
  useLayoutEffect(() => {
    if (!open) {
      setMenuPos(null);
      return undefined;
    }

    const place = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      setMenuPos({ left: rect.left, top: rect.bottom + 4, width: rect.width });
    };

    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;

    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const menuStyle = menuPos
    ? ({
        left: `${menuPos.left}px`,
        top: `${menuPos.top}px`,
        width: `${menuPos.width}px`,
        ...(menuRows ? { ["--tselect-rows" as string]: String(menuRows) } : {}),
      } as CSSProperties)
    : undefined;

  return (
    <div
      className={`tselect ${open ? "open" : ""} ${className}`.trim()}
      data-terminal-control="true"
      ref={rootRef}
    >
      <button
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className="tselect-trigger"
        disabled={options.length === 0}
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        type="button"
      >
        <span className="tselect-value">{selected?.label ?? value}</span>
        <span className="tselect-caret" aria-hidden="true">
          v
        </span>
      </button>
      {open ? (
        <div
          className={`tselect-menu${menuRows ? " rows" : ""}`}
          role="listbox"
          aria-label={ariaLabel}
          style={menuStyle}
        >
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <button
                aria-selected={isSelected}
                className={isSelected ? "tselect-option selected" : "tselect-option"}
                key={option.value}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                role="option"
                type="button"
              >
                <span className="tselect-mark" aria-hidden="true">
                  {isSelected ? ">" : " "}
                </span>
                <span className="tselect-option-label">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 数字步进原子：输入框 + 右侧蓝色上下箭头按钮（复用 TerminalSelect 的 cyan caret 箭头来源）。
 * **弃用浏览器默认 number spinner**（CSS `appearance:none` 去原生箭头），统一终端蓝箭头观感。
 * 值与边界由调用方控制：`onChange` 收 clamp 后的数字；`min`/`max`/`step` 决定步进与夹取。
 * 状态/语义不在本原子着色——它只是受控数字输入，配色随 token（边框 cyan focus、箭头 cyan）。
 */
export function NumberStepper({
  value,
  onChange,
  min,
  max,
  step = 1,
  ariaLabel,
  id,
}: {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  ariaLabel: string;
  id?: string;
}) {
  const clamp = (next: number) => {
    let v = next;
    if (typeof min === "number") v = Math.max(min, v);
    if (typeof max === "number") v = Math.min(max, v);
    return v;
  };
  const commit = (next: number) => {
    if (Number.isNaN(next)) return;
    onChange(clamp(next));
  };
  const atMax = typeof max === "number" && value >= max;
  const atMin = typeof min === "number" && value <= min;

  return (
    <div className="num-stepper" data-terminal-control="true">
      <input
        aria-label={ariaLabel}
        className="num-stepper-input"
        id={id}
        inputMode="numeric"
        max={max}
        min={min}
        onChange={(event) => commit(Number(event.target.value))}
        step={step}
        type="number"
        value={value}
      />
      <span className="num-stepper-arrows" aria-hidden="true">
        <button
          className="num-stepper-btn up"
          disabled={atMax}
          onClick={() => commit(value + step)}
          tabIndex={-1}
          type="button"
        >
          ^
        </button>
        <button
          className="num-stepper-btn down"
          disabled={atMin}
          onClick={() => commit(value - step)}
          tabIndex={-1}
          type="button"
        >
          v
        </button>
      </span>
    </div>
  );
}

/**
 * 探测延迟格式化（统一真源）：毫秒 → 秒、保留两位小数（2026-06-12 用户要求 ms→s）。
 * 例：345ms → `0.35s`、4009ms → `4.01s`、0 → `0.00s`。GroupsPage 目录行/抽屉 + 托盘 pill 共用。
 */
export function formatLatency(latencyMs: number) {
  return `${(latencyMs / 1000).toFixed(2)}s`;
}

export function formatUsd(value: number | null, unlimitedLabel = "unlimited") {
  if (value === null) return unlimitedLabel;
  return `$${value.toFixed(2)}`;
}

export function quotaToneFor(remainingUsd: number | null, thresholds: QuotaThresholds): HealthTone {
  if (remainingUsd === null) return "cyan";
  if (remainingUsd < thresholds.redUsd) return "red";
  if (remainingUsd < thresholds.yellowUsd) return "amber";
  return "green";
}

export function QuotaMeter({
  remainingUsd,
  thresholds,
  unlimitedLabel = "unlimited",
}: {
  remainingUsd: number | null;
  thresholds: QuotaThresholds;
  unlimitedLabel?: string;
}) {
  if (remainingUsd === null) {
    return (
      <span className="meter">
        <span className="f">{unlimitedLabel}</span>
        <b>--</b>
      </span>
    );
  }

  const tone = quotaToneFor(remainingUsd, thresholds);

  return (
    <span className="meter">
      <span className={`money ${tone}`}>{formatUsd(remainingUsd, unlimitedLabel)}</span>
    </span>
  );
}

export function keyValidityTone(status: KeyValidityStatus): HealthTone {
  if (status === "valid") return "green";
  if (status === "unknown") return "amber";
  return "red";
}

export function groupRequestTone(status: GroupConnectivityStatus): HealthTone {
  if (status === "ok") return "green";
  if (status === "timeout" || status === "unknown") return "amber";
  return "red";
}

export function healthTone(status: HealthStatus): HealthTone {
  if (status === "ok") return "green";
  if (status === "warn" || status === "unknown") return "amber";
  return "red";
}
