import { useState } from "react";
import type {
  DeployToolState,
  EventLogEntry,
  GroupSnapshot,
  GroupWatchConfig,
  KeySnapshot,
  ProbeAttribution,
  ProbeResult,
  ServerProfile,
  SpendReadout,
  SummaryMetrics,
  WatchConfig,
} from "../lib/models";
import { formatEventMessage, type Locale, type ThemeMode, type Translator } from "../lib/i18n";
import {
  LOG_MAX_AGE_DAYS_BOUNDS,
  LOG_MAX_ENTRIES_BOUNDS,
  QUOTA_REFRESH_INTERVAL_MS,
} from "../lib/stateService";
import type { PlatformConfigPaths } from "../lib/platformPaths";
import { remainingUsdForUsage, usedUsdForUsage } from "../lib/quota";
import { KeyTable, keyValidityLabelFor } from "./KeyTable";
import {
  ConnectionSettings,
  type ConnectionCredentialHandle,
  type ConnectionServiceHandle,
} from "./ConnectionSettings";
import {
  BrandLink,
  Button,
  Dot,
  formatLatency,
  formatUsd,
  type HealthTone,
  IconToggle,
  keyValidityTone,
  NumberStepper,
  PlayPauseButton,
  QuotaMeter,
  quotaToneFor,
  SectionHeader,
  StatusBadge,
  StatusIcon,
  TerminalSelect,
} from "./ui";

export interface PageProps {
  state: DeployToolState;
  summary: SummaryMetrics;
  paths: PlatformConfigPaths;
  locale: Locale;
  theme: ThemeMode;
  t: Translator;
  onToggleWatch: (keyId: string) => void;
  /** 异步探测/刷新 intents 返回 Promise——`Button` 原子据此自动进入等待态（沙漏 + 禁点）。 */
  onTestKey: (keyId: string) => void | Promise<unknown>;
  onTestRequest: (keyId: string) => void | Promise<unknown>;
  onTestGroupProbe: (groupId: string) => void | Promise<DeployToolState>;
  onRefresh: () => void | Promise<unknown>;
  onQuickTest: () => void | Promise<unknown>;
  onTogglePause: () => void;
  onUpdateWatch: (patch: Partial<WatchConfig>) => void;
  /**
   * 分组关注 toggle（app-shell change 001-group-watch-ui · TODO-C1）。绑定 app-state/006 `toggleGroupWatch`。
   * GroupsPage ★ 列点击发此意图；本片不直接改状态，写回 / 持久化由 app-state/006 完成。
   */
  onToggleGroupWatch: (groupId: string) => void;
  /**
   * 分组探针配置浅合并（app-shell change 001-group-watch-ui · TODO-C1）。绑定 app-state/006 `updateGroupWatchConfig`。
   * GroupsPage 探测模型 / 频率 / 启停编辑器发此意图（patch 仅含被改字段）；只改配置、不触发探测（定时语义 006 只存不消费）。
   */
  onUpdateGroupWatchConfig: (groupId: string, patch: Partial<GroupWatchConfig>) => void;
  /**
   * 设 / 换分组探针 key（app-shell change 001-group-watch-ui · TODO-C1）。绑定 app-state/006 `setGroupProbeKey`。
   * GroupsPage 探针 key 下拉选择发此意图；建议求解（probeModel）由 006 经 group-monitor/003 算。
   */
  onSetGroupProbeKey: (groupId: string, probeKeyId?: string) => void;
  onUpdateServer: (patch: Partial<ServerProfile>) => void;
  /**
   * 清空事件日志（app-shell change 004-log-page-dashboard-slim · TODO-C6）。绑定 app-state/011
   * `clearEventLog`——清空后留一条 `events.logCleared` 审计条目 + 落盘（语义归 state 层）。
   */
  onClearEventLog: () => void;
  onThemeChange: (theme: ThemeMode) => void;
  onLocaleChange: (locale: Locale) => void;
  /**
   * 注入时钟（app-shell change 002-watch-retirement · TODO-C2）：相对时间标签（「N 分钟前」）以注入
   * `now()` 计算保确定性（与仓库确定性纪律一致，不直读系统时钟）。缺省回落 `() => new Date()`（App 生产路径）。
   */
  now?: () => Date;
  /**
   * app-state 句柄（连接「校验连接」编排：写连接档 + 探活）。SettingsPage 连接配置区用。
   * 可注入便于测试（settings change 001 · fork A）。
   */
  service: ConnectionServiceHandle;
  /** 凭据存储句柄（落存 token / probe / exists）。SettingsPage 连接配置区用；默认真实单例。 */
  credential?: ConnectionCredentialHandle;
}

const formatSeconds = (ms: number) => Math.round(ms / 1000);
const localeName = (locale: Locale) => (locale === "zh" ? "zh-CN" : "en-US");

/** 相对时间分档毫秒常量（app-shell change 002-watch-retirement · §3.A.1 口径）。 */
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * 检测时刻 → 相对时间标签（app-shell change 002-watch-retirement · TODO-C2，spec §3.3 第 11 条扩展）。
 *
 * 口径（本片钉死）：`<60s`「刚刚」；`<60min`「N 分钟前」；`<24h`「N 小时前」；`<7d`「N 天前」；
 * `≥7d` 显示本地日期（按 locale 的本地格式）。恢复自持久化的旧结果（app-state/007 checkedAt）由此
 * 可被识别为「旧」、不冒充新鲜；未检测 / 未探测由调用方显占位标签、**不调本函数**（不伪造时间）。
 *
 * 纯函数、确定性：吃注入的 `now`（不直读系统时钟，测试注入固定时刻）；负 diff（时钟回拨 / 未来
 * 时间戳）并入「刚刚」档，不显负数。i18n `time.*` 键 en/zh 双语，`{n}` 占位由本函数替换。
 */
export const formatRelativeTime = (iso: string, now: Date, t: Translator, locale: Locale): string => {
  const diffMs = now.getTime() - new Date(iso).getTime();
  if (diffMs < MINUTE_MS) return t("time.justNow");
  if (diffMs < HOUR_MS) return t("time.minutesAgo").replace("{n}", String(Math.floor(diffMs / MINUTE_MS)));
  if (diffMs < DAY_MS) return t("time.hoursAgo").replace("{n}", String(Math.floor(diffMs / HOUR_MS)));
  if (diffMs < 7 * DAY_MS) return t("time.daysAgo").replace("{n}", String(Math.floor(diffMs / DAY_MS)));
  return new Date(iso).toLocaleDateString(localeName(locale));
};

/** PageProps.now 缺省回落（生产路径真实时钟；测试经 props 注入固定时刻覆盖）。 */
const defaultNow = () => new Date();
const defaultPromoUrl = import.meta.env.VITE_PROMO_URL ?? "https://deploy-api.com";
const defaultPromoLabel = import.meta.env.VITE_PROMO_LABEL ?? "deploy-api";

/**
 * 探测结果 → 状态详情串（2026-06-12 收口第二步：状态徽章下的 ksub 详情）。
 * dim2 执行过（真实请求发生）→ 「模型 · 延迟ms · 相对时间」；dim2 未执行（probe-failed /
 * probe-key-invalid / unprobeable）→ 只显相对时间；未探测（无 probe/checkedAt）→ null（不伪造）。
 * GroupsPage 目录行 / Overview 关注分组表共用，与托盘 pill 同口径。
 */
export const probeStatusDetail = (
  probe: Pick<ProbeResult, "checkedAt" | "dim2"> | undefined,
  now: Date,
  t: Translator,
  locale: Locale,
): string | null => {
  if (!probe?.checkedAt) return null;
  const parts: string[] = [];
  if (probe.dim2) parts.push(probe.dim2.model, formatLatency(probe.dim2.latencyMs));
  parts.push(formatRelativeTime(probe.checkedAt, now, t, locale));
  return parts.join(" · ");
};

function levelTone(level: EventLogEntry["level"]) {
  if (level === "ok") return "green-t";
  if (level === "warn") return "amber-t";
  if (level === "fail") return "red-t";
  return "cyan-t";
}

const formatRatio = (ratio: number | "auto" | "unknown") => (typeof ratio === "number" ? `${ratio}x` : ratio);
const isSameLabel = (a: string, b: string) => a.trim() === b.trim();
const keysForGroup = (keys: KeySnapshot[], groupId: string) => keys.filter((key) => key.groupId === groupId);
const formatUsage = (tokens: number) => {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
};

const spendTokenTotal = (spend?: SpendReadout): number | null =>
  spend?.token.availability === "available"
    ? spend.buckets.reduce((sum, bucket) => sum + bucket.tokenUsed, 0)
    : null;

const formatTokenMillions = (tokens: number | null, locale: Locale, noDataLabel: string) => {
  if (tokens === null) return noDataLabel;
  const millions = tokens / 1_000_000;
  return `${millions.toLocaleString(localeName(locale), {
    maximumFractionDigits: millions > 0 && millions < 0.1 ? 3 : 2,
  })}M`;
};

const probeKeyForGroup = (
  state: DeployToolState,
  groupId: string,
  config: GroupWatchConfig | undefined,
): KeySnapshot | undefined => {
  const groupKeys = keysForGroup(state.keys, groupId);
  if (config?.probeKeyId) {
    const configured = groupKeys.find((key) => key.id === config.probeKeyId);
    if (configured) return configured;
  }
  return groupKeys[0];
};

type ProviderKind = "openai" | "anthropic" | "deepseek" | "other";

interface ProviderBadgeInfo {
  kind: ProviderKind;
  label: string;
  mark: string;
}

const providerRank: Record<ProviderKind, number> = {
  openai: 0,
  anthropic: 1,
  deepseek: 2,
  other: 3,
};

const normalizeProviderName = (value: string): ProviderBadgeInfo => {
  const normalized = value.trim();
  const lower = normalized.toLowerCase();
  if (
    lower.includes("openai") ||
    lower.includes("gpt") ||
    lower.includes("dall-e") ||
    /^o\d/.test(lower)
  ) {
    return { kind: "openai", label: "OpenAI", mark: "OA" };
  }
  if (lower.includes("anthropic") || lower.includes("claude")) {
    return { kind: "anthropic", label: "Anthropic", mark: "A" };
  }
  if (lower.includes("deepseek")) {
    return { kind: "deepseek", label: "DeepSeek", mark: "DS" };
  }
  return { kind: "other", label: normalized || "Other", mark: "AI" };
};

const providersForGroup = (group: GroupSnapshot): ProviderBadgeInfo[] => {
  const knownByLabel = new Map<string, ProviderBadgeInfo>();
  const otherByLabel = new Map<string, ProviderBadgeInfo>();
  const rawValues = [...group.modelFamilies, ...group.models];
  for (const raw of rawValues) {
    const info = normalizeProviderName(raw);
    const target = info.kind === "other" ? otherByLabel : knownByLabel;
    if (!target.has(info.label)) target.set(info.label, info);
  }
  const providers = knownByLabel.size > 0 ? knownByLabel : otherByLabel;
  return Array.from(providers.values()).sort(
    (a, b) => providerRank[a.kind] - providerRank[b.kind] || a.label.localeCompare(b.label),
  );
};

function ProviderBadge({ provider }: { provider: ProviderBadgeInfo }) {
  return (
    <span className={`provider-badge ${provider.kind}`} title={provider.label}>
      <span className="provider-logo" aria-hidden="true">
        {provider.mark}
      </span>
      <span className="provider-name">{provider.label}</span>
    </span>
  );
}

function ProviderBadgeList({ providers, emptyLabel }: { providers: ProviderBadgeInfo[]; emptyLabel: string }) {
  if (providers.length === 0) return <span className="muted-text">{emptyLabel}</span>;
  return (
    <div className="provider-list">
      {providers.map((provider) => (
        <ProviderBadge provider={provider} key={provider.label} />
      ))}
    </div>
  );
}

function WatchedKeyQuotaTable({
  keys,
  groups,
  state,
  t,
  locale,
  now,
}: {
  keys: KeySnapshot[];
  groups: GroupSnapshot[];
  state: DeployToolState;
  t: Translator;
  locale: Locale;
  now: () => Date;
}) {
  return (
    <div className="table-wrap">
      <table className="quota-watch-table">
        <thead>
          <tr>
            <th>{t("table.key")}</th>
            <th>{t("table.group")}</th>
            <th>{t("table.remainingQuota")}</th>
            <th>{t("table.usedQuota")}</th>
            <th>{t("table.usedTokens")}</th>
            {/* 最近有效性 + 检测时间列（change 002-watch-retirement · TODO-C2，消费 007 跨重启 checkedAt）。 */}
            <th>{t("table.lastValidity")}</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const group = groups.find((item) => item.id === key.groupId);
            const groupLabel = group?.label ?? key.groupId;
            const showGroupId = !isSameLabel(groupLabel, key.groupId);
            const remainingUsd = remainingUsdForUsage(key.usage);
            const usedUsd = usedUsdForUsage(key.usage);
            const validity = key.health.keyValidity;
            const usedTone =
              remainingUsd === null
                ? "cyan"
                : quotaToneFor(remainingUsd, {
                    redUsd: usedUsd,
                    yellowUsd: usedUsd * 2,
                  });
            return (
              <tr key={key.id}>
                <td>
                  <b className="kn">{key.name}</b>
                  <span className="ksub">{key.maskedKey}</span>
                </td>
                <td>
                  <span className="group-readonly" title={t("table.groupReadonly")}>
                    <b className="kn">{groupLabel}</b>
                    {showGroupId ? <span className="ksub">{key.groupId}</span> : null}
                  </span>
                </td>
                <td>
                  <QuotaMeter
                    remainingUsd={remainingUsd}
                    thresholds={state.watch.quotaThresholds}
                    unlimitedLabel={t("common.unlimited")}
                  />
                </td>
                <td>
                  <span className="meter">
                    <span className={`money ${usedTone}`}>{formatUsd(usedUsd)}</span>
                  </span>
                </td>
                <td>
                  <span className="usage">{formatUsage(key.usage.usedTokens)}</span>
                  <span className="ksub">{t("table.tokens")}</span>
                </td>
                <td>
                  {/* 最近有效性：status 文字标签（StatusBadge，不只靠颜色）+ 相对时间（ksub 次级文本，
                      复用既有样式不引新类，change-review P1-3）；unknown 显「未检测」**无时间**（不伪造）。 */}
                  <StatusBadge
                    tone={keyValidityTone(validity.status)}
                    label={keyValidityLabelFor(validity.status, t)}
                  />
                  {validity.status !== "unknown" && validity.checkedAt ? (
                    <span className="ksub">{formatRelativeTime(validity.checkedAt, now(), t, locale)}</span>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 分组连通四态归因 → { tone, label }（app-shell change 001-group-watch-ui · TODO-G2）。
 *
 * 枚举来源 `ProbeAttribution`（`src/lib/models.ts`，五态，群组连通归因的领域真源）：
 *   - `healthy`           → green / 「通」
 *   - `probe-key-invalid` → red   / 「探针失效」（key 被明确拒绝：auth/permission/quota）
 *   - `probe-failed`      → amber / 「探测失败」（网络/超时等非 key 之罪，无法判定——不冤判 red）
 *   - `group-route-down`  → red   / 「组路由挂」
 *   - `unprobeable`       → amber / 「无法探测」（无 key 无法测）
 *   - `undefined`         → amber / 「未探测」（无 `probeResults[id]` = 未触发探测）
 *
 * **「未探测」是 UI 层对 `attribution===undefined`（无 `probeResults[id]`）的投影、非领域态**——
 * 与 `unprobeable`（无 key 无法测）区分，**不伪造「通」**。纯映射、同输入同输出。
 */
function attributionBadge(
  attribution: ProbeAttribution | undefined,
  t: Translator,
): { tone: HealthTone; label: string } {
  switch (attribution) {
    case "healthy":
      return { tone: "green", label: t("groups.attr.healthy") };
    case "probe-key-invalid":
      return { tone: "red", label: t("groups.attr.probeKeyInvalid") };
    case "probe-failed":
      // 探测通道失败（network/timeout/server）≠ key/组挂——amber 提示重试，不亮红灯冤判。
      return { tone: "amber", label: t("groups.attr.probeFailed") };
    case "group-route-down":
      return { tone: "red", label: t("groups.attr.groupRouteDown") };
    case "unprobeable":
      return { tone: "amber", label: t("groups.attr.unprobeable") };
    default:
      // 无 probeResults[id]（未触发探测）→ 未探测占位（与无法探测区分、不伪造通）。
      return { tone: "amber", label: t("groups.attr.unprobed") };
  }
}

export function OverviewPage(props: PageProps) {
  const { state, summary, t, locale, now = defaultNow } = props;
  const watched = state.keys.filter((key) => key.watched);
  const watchedGroups = state.groups
    .filter((group) => state.groupWatch[group.id]?.watched)
    .map((group) => {
      const config = state.groupWatch[group.id];
      return {
        group,
        config,
        probe: state.probeResults[group.id],
        probeKey: probeKeyForGroup(state, group.id, config),
      };
    });
  const quotaTone = quotaToneFor(summary.remainingUsd, state.watch.quotaThresholds);
  const totalQuotaLabel = state.balance ? t("overview.accountTotal") : t("overview.totalSnapshot");
  const noSpendData = t("common.noneYet");
  const todayTokenLabel = formatTokenMillions(spendTokenTotal(state.spend), locale, noSpendData);
  const weekTokenLabel = formatTokenMillions(spendTokenTotal(state.weekSpend), locale, noSpendData);

  return (
    <div className="scroll">
      <SectionHeader
        title={t("overview.host")}
        tag={
          <>
            {/* 双节奏展示（010 节奏简化）：额度刷新固定 30s（不耗额度）· 分组探测全局频率（耗额度、
                设置页可配）。悬停说明完整口径——用户对「什么在自动跑、各多久、花不花钱」一目了然。 */}
            <span title={t("watch.schedulerHint")}>
              {t("watch.scheduler")} {formatSeconds(QUOTA_REFRESH_INTERVAL_MS)}s ·{" "}
              {t("watch.probeCadence")} {formatSeconds(state.watch.probeIntervalMs)}s
            </span>{" "}
            |{" "}
            <StatusIcon
              paused={state.watch.paused}
              label={state.watch.paused ? t("common.paused") : t("common.live")}
            />{" "}
            {/* 监控页退役后「立即测试 / 暂停」入口收敛点之一（change 002-watch-retirement · §2.1：
                Overview 顶部 + 托盘 + KeysPage）。启停改 PlayPauseButton 图标钮（fix 2026-06-12：
                状态=呼吸点+文字（StatusIcon），动作=▶/⏸ 图标钮，状态与动作视觉分家）。
                「立即探测」→「探测关注分组」自明化（标签即语义，免依赖 tooltip）。 */}
            <Button size="sm" onClick={props.onQuickTest}>
              {t("watch.runNow")}
            </Button>
            <PlayPauseButton
              paused={state.watch.paused}
              onToggle={props.onTogglePause}
              pauseLabel={t("watch.pause")}
              resumeLabel={t("watch.resume")}
            />
          </>
        }
      >
        {defaultPromoUrl}
      </SectionHeader>
      <div className="tiles">
        <div className="tile">
          <div className="k">{t("overview.usedQuota")}</div>
          <div className="v">{formatUsd(summary.usedQuotaUsd, t("common.unlimited"))}</div>
          <div className="n">{totalQuotaLabel} {formatUsd(summary.totalQuotaUsd, t("common.unlimited"))}</div>
        </div>
        <div className="tile">
          <div className="k">{t("overview.todaySpend")}</div>
          <div className="v">{formatUsd(state.spend?.money.windowQuotaUsd ?? null, noSpendData)}</div>
          <div className="n">{todayTokenLabel} {t("table.tokens")}</div>
        </div>
        <div className="tile">
          <div className="k">{t("overview.weekSpend")}</div>
          <div className="v">{formatUsd(state.weekSpend?.money.windowQuotaUsd ?? null, noSpendData)}</div>
          <div className="n">{weekTokenLabel} {t("table.tokens")}</div>
        </div>
        <div className="tile">
          <div className="k">{t("overview.remaining")}</div>
          <div className={`v ${quotaTone}`}>{formatUsd(summary.remainingUsd, t("common.unlimited"))}</div>
          <div className="n">{t("overview.remainingNote")}</div>
        </div>
        <div className="tile">
          {/* 文案消歧（2026-06-12）：标题「连通性」→「关注分组连通」，小字注明数据是最近一次探测的快照。 */}
          <div className="k">{t("overview.connectivity")}</div>
          <div className="v amber">
            {summary.connectivity.ok}/{summary.watchedGroups}
          </div>
          <div className="n">
            {t("overview.lastProbeNote")} · {summary.connectivity.warn} {t("common.warn")} | {summary.connectivity.fail} {t("common.fail")}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="ph">
          <b>{t("overview.watchedKeys")}</b>
          {/* 010 节奏简化：额度刷新固定 30s、走管理接口不耗模型额度——在数据旁就地说明（用户有数）。 */}
          <span>| {t("overview.quotaSplit")} · {t("overview.quotaAutoRefreshNote")}</span>
          {/* key 级计数改用「额度关注」语义键（change 002 · TODO-C4 语义分家）；group 级仍用 overview.monitored。 */}
          <span className="r">{watched.length} {t("overview.quotaWatched")}</span>
        </div>
        <WatchedKeyQuotaTable
          keys={watched}
          groups={state.groups}
          state={state}
          t={t}
          locale={locale}
          now={now}
        />
      </div>

      {watchedGroups.length > 0 ? (
        <div className="panel">
          <div className="ph">
            <b>{t("overview.watchedGroups")}</b>
            <span>| {t("overview.groupHealthSplit")}</span>
            <span className="r">{watchedGroups.length} {t("overview.monitored")}</span>
          </div>
          <div className="table-wrap">
            <table className="group-table overview-group-table">
              <thead>
                <tr>
                  <th>{t("groups.group")}</th>
                  <th>{t("groups.probeKey")}</th>
                  <th>{t("groups.providers")}</th>
                  <th>{t("groups.status")}</th>
                  <th>{t("groups.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {watchedGroups.map(({ group, probe, probeKey }) => {
                  const badge = attributionBadge(probe?.attribution, t);
                  return (
                    <tr className="group-row" key={group.id}>
                      <td>
                        <b className="kn">{group.label}</b>
                        {!isSameLabel(group.label, group.id) ? <span className="ksub">{group.id}</span> : null}
                      </td>
                      <td>
                        {probeKey ? (
                          <>
                            <b className="kn">{probeKey.name}</b>
                            <span className="ksub">{probeKey.maskedKey}</span>
                          </>
                        ) : (
                          <span className="muted-text">{t("groups.noProbeKey")}</span>
                        )}
                      </td>
                      <td>
                        <ProviderBadgeList
                          providers={providersForGroup(group)}
                          emptyLabel={t("groups.noProviders")}
                        />
                      </td>
                      <td>
                        <StatusBadge tone={badge.tone} label={badge.label} />
                        {/* 状态详情（2026-06-12）：dim2 执行过 → 模型 · 延迟 · 相对时间；未探测 → 无详情不伪造。 */}
                        {(() => {
                          const detail = probeStatusDetail(probe, now(), t, locale);
                          return detail ? <span className="ksub">{detail}</span> : null;
                        })()}
                      </td>
                      <td>
                        <Button
                          disabled={!probeKey}
                          onClick={() => (probeKey ? props.onTestGroupProbe(group.id) : undefined)}
                          size="sm"
                          title={probeKey ? t("groups.testProbe") : t("groups.noProbeKey")}
                        >
                          <span className="btn-ico" aria-hidden="true">{">"}</span>
                          {t("groups.probeAction")}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* dashboard 瘦身：客户端注入入口隐藏，事件日志迁出到独立页；Overview 只保留查看/监控面板。 */}
    </div>
  );
}

export function KeysPage(props: PageProps) {
  const { state, summary, t } = props;

  return (
    <div className="scroll">
      <SectionHeader title={t("keys.title")} tag={t("keys.masked")}>
        {summary.totalKeys} {t("keys.total")} | {summary.watchedKeys} {t("common.watched")} | {summary.availableKeys} {t("common.keyValid")}
      </SectionHeader>
      <div className="toolbar">
        <Button variant="go" onClick={props.onRefresh}>{t("keys.refresh")}</Button>
        <Button onClick={props.onQuickTest}>{t("keys.testWatched")}</Button>
        <span>{t("keys.explain")}</span>
      </div>
      <div className="panel">
        <KeyTable {...props} keys={state.keys} groups={state.groups} />
      </div>
    </div>
  );
}

/**
 * 单组探针配置编辑器（app-shell change 001-group-watch-ui · TODO-C3；010/012 收口后配置面 =
 * 探针 key / 探测模型——per-group 频率退场（010，节奏由设置页**全局探测频率**统一控制）、
 * per-group 启停退场（012，关注即探测、总闸在总览））。
 * 全复用既有原子（`TerminalSelect` / `StatusBadge`），零内联原子、零内联 style。
 *
 * **无候选 key 组**（`groupKeys` 为空）→ **不渲染探针 key 的 `TerminalSelect`**，改用既有 `StatusBadge`
 * amber「无法探测」（与 status 列 unprobeable 同 `StatusBadge` 语言）+ 既有文本原子引导（i18n，不接 createToken、
 * 零原子改动——见 change §2.1 落点裁定）。探测模型 options 空（无 availableModels）→ `TerminalSelect` 自身空态、不崩。
 */
function GroupProbeConfigEditor({
  group,
  config,
  groupKeys,
  availableModels,
  t,
  onUpdateGroupWatchConfig,
  onSetGroupProbeKey,
}: {
  group: GroupSnapshot;
  config: GroupWatchConfig | undefined;
  groupKeys: KeySnapshot[];
  availableModels: string[];
  t: Translator;
  onUpdateGroupWatchConfig: (groupId: string, patch: Partial<GroupWatchConfig>) => void;
  onSetGroupProbeKey: (groupId: string, probeKeyId?: string) => void;
}) {
  const keyOptions = groupKeys.map((key) => ({
    value: key.id,
    label: `${key.name} ${key.maskedKey}`,
  }));
  const modelSource = availableModels.length > 0 ? availableModels : group.models;
  const modelOptions = modelSource.map((model) => ({ value: model, label: model }));

  return (
    <div className="group-config">
      <div className="group-config-item">
        <span className="group-config-label">{t("groups.probeKey")}</span>
        {groupKeys.length > 0 ? (
          <TerminalSelect
            ariaLabel={t("groups.probeKey")}
            options={keyOptions}
            value={config?.probeKeyId ?? ""}
            onChange={(probeKeyId) => onSetGroupProbeKey(group.id, probeKeyId)}
          />
        ) : (
          // 无候选 key：复用既有 StatusBadge amber「无法探测」+ 文本引导（零原子改动、不接 createToken）。
          <span className="group-config-nokey">
            <StatusBadge tone="amber" label={t("groups.attr.unprobeable")} />
            <span className="group-config-guide">{t("groups.noKeyGuide")}</span>
          </span>
        )}
      </div>
      <div className="group-config-item">
        <span className="group-config-label">{t("groups.probeModel")}</span>
        <TerminalSelect
          ariaLabel={t("groups.probeModel")}
          options={modelOptions}
          value={config?.probeModel ?? ""}
          onChange={(probeModel) => onUpdateGroupWatchConfig(group.id, { probeModel })}
        />
      </div>
      {/* 探测频率行退役（010）：节奏由设置页「分组探测频率」全局统一控制；
          启停开关退役（012）：关注即探测——「已关注但停用探测」冗余第三态消除，总闸在总览。 */}
    </div>
  );
}

export function GroupsPage(props: PageProps) {
  const {
    state,
    t,
    locale,
    now = defaultNow,
    onToggleGroupWatch,
    onUpdateGroupWatchConfig,
    onSetGroupProbeKey,
    onTestGroupProbe,
  } = props;
  const [selectedGroupId, setSelectedGroupId] = useState<string | undefined>();
  const selectedGroup = state.groups.find((group) => group.id === selectedGroupId);
  const selectedConfig = selectedGroup ? state.groupWatch[selectedGroup.id] : undefined;
  const selectedProbe = selectedGroup ? state.probeResults[selectedGroup.id] : undefined;
  const selectedBadge = attributionBadge(selectedProbe?.attribution, t);
  const selectedGroupKeys = selectedGroup
    ? state.keys.filter((key) => key.groupId === selectedGroup.id)
    : [];
  const selectedAvailableModels = selectedProbe?.dim1.availableModels ?? [];
  const catalogDesc =
    state.dataSource === "live" ? t("groups.catalogDescLive") : t("groups.catalogDescMock");
  const probeTokenForGroup = (groupId: string, config: GroupWatchConfig | undefined) => {
    return probeKeyForGroup(state, groupId, config)?.id;
  };
  const selectedProbeToken = selectedGroup
    ? probeTokenForGroup(selectedGroup.id, selectedConfig)
    : undefined;

  return (
    <div className="scroll">
      <SectionHeader
        title={t("groups.title")}
        tag={state.dataSource === "live" ? t("groups.dataLive") : t("groups.dataMock")}
      >
        {t("groups.desc")}
      </SectionHeader>
      <div className="panel">
        <div className="ph">
          <b>{t("groups.catalog")}</b>
          <span>| {catalogDesc}</span>
          <span className="r">{state.groups.length} {t("groups.total")}</span>
        </div>
        <div className={selectedGroup ? "group-layout" : "group-layout closed"}>
          <div className="table-wrap">
            <table className="group-table">
              <thead>
                <tr>
                  <th>{t("groups.watch")}</th>
                  <th>{t("groups.group")}</th>
                  <th>{t("groups.ratio")}</th>
                  <th>{t("groups.providers")}</th>
                  <th>{t("groups.models")}</th>
                  <th>{t("groups.status")}</th>
                  <th>{t("groups.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {state.groups.map((group) => {
                  const config = state.groupWatch[group.id];
                  const watched = config?.watched ?? false;
                  const probe = state.probeResults[group.id];
                  const badge = attributionBadge(probe?.attribution, t);
                  const providers = providersForGroup(group);
                  const selected = selectedGroup?.id === group.id;
                  const probeTokenId = probeTokenForGroup(group.id, config);
                  return (
                    <tr
                      aria-selected={selected}
                      className={selected ? "group-row selected" : "group-row"}
                      key={group.id}
                      onClick={() => setSelectedGroupId(group.id)}
                      tabIndex={0}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setSelectedGroupId(group.id);
                        }
                      }}
                    >
                      <td>
                        <span
                          className="group-row-action"
                          onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => event.stopPropagation()}
                        >
                          <IconToggle
                            variant="star"
                            active={watched}
                            ariaLabel={watched ? t("groups.unwatchGroup") : t("groups.watchGroup")}
                            label={watched ? t("groups.watched") : t("groups.notWatched")}
                            onToggle={() => onToggleGroupWatch(group.id)}
                          />
                        </span>
                      </td>
                      <td>
                        <b className="kn">{group.label}</b>
                        {!isSameLabel(group.label, group.id) ? <span className="ksub">{group.id}</span> : null}
                      </td>
                      <td>
                        <span className="ratio-pill">{formatRatio(group.ratio)}</span>
                      </td>
                      <td>
                        <ProviderBadgeList providers={providers} emptyLabel={t("groups.noProviders")} />
                      </td>
                      <td>
                        <span className="metric-inline">
                          {group.models.length} {t("groups.modelCount")}
                        </span>
                      </td>
                      <td>
                        <StatusBadge tone={badge.tone} label={badge.label} />
                        {/* status 徽章随附状态详情（2026-06-12：模型 · 延迟 · 相对时间，dim2 未执行只显时间）；
                            「未探测」分支无 probe → 无详情（不伪造）。 */}
                        {(() => {
                          const detail = probeStatusDetail(probe, now(), t, locale);
                          return detail ? <span className="ksub">{detail}</span> : null;
                        })()}
                      </td>
                      <td>
                        <span
                          className="group-row-action"
                          onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => event.stopPropagation()}
                        >
                          <Button
                            disabled={!probeTokenId}
                            onClick={() => (probeTokenId ? onTestGroupProbe(group.id) : undefined)}
                            size="sm"
                            title={probeTokenId ? t("groups.testProbe") : t("groups.noProbeKey")}
                          >
                            <span className="btn-ico" aria-hidden="true">{">"}</span>
                            {t("groups.probeAction")}
                          </Button>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {selectedGroup ? (
            <aside className="group-detail-drawer" aria-label={t("groups.details")}>
              <>
                <div className="drawer-head">
                  <div>
                    <b>{selectedGroup.label}</b>
                    {!isSameLabel(selectedGroup.label, selectedGroup.id) ? <span>{selectedGroup.id}</span> : null}
                  </div>
                  <div className="drawer-head-actions">
                    <StatusBadge tone={selectedBadge.tone} label={selectedBadge.label} />
                    <Button
                      disabled={!selectedProbeToken}
                      onClick={() => (selectedGroup ? onTestGroupProbe(selectedGroup.id) : undefined)}
                      size="sm"
                      title={selectedProbeToken ? t("groups.testProbe") : t("groups.noProbeKey")}
                    >
                      <span className="btn-ico" aria-hidden="true">{">"}</span>
                      {t("groups.probeAction")}
                    </Button>
                  </div>
                </div>
                <div className="drawer-section">
                  <b>{t("groups.summary")}</b>
                  <div className="detail-grid">
                    <span>{t("groups.ratio")}</span>
                    <strong>{formatRatio(selectedGroup.ratio)}</strong>
                    <span>{t("groups.providers")}</span>
                    <ProviderBadgeList
                      providers={providersForGroup(selectedGroup)}
                      emptyLabel={t("groups.noProviders")}
                    />
                    <span>{t("groups.route")}</span>
                    {selectedGroup.routeHint ? (
                      <code className="route-code">{selectedGroup.routeHint}</code>
                    ) : (
                      <span className="muted-text">{t("groups.noRouteHint")}</span>
                    )}
                    <span>{t("groups.description")}</span>
                    <strong>{selectedGroup.desc ?? t("groups.noDescription")}</strong>
                  </div>
                </div>
                <div className="drawer-section">
                  <b>{t("groups.config")}</b>
                  <GroupProbeConfigEditor
                    group={selectedGroup}
                    config={selectedConfig}
                    groupKeys={selectedGroupKeys}
                    availableModels={selectedAvailableModels}
                    t={t}
                    onUpdateGroupWatchConfig={onUpdateGroupWatchConfig}
                    onSetGroupProbeKey={onSetGroupProbeKey}
                  />
                </div>
                <div className="drawer-section">
                  <b>{t("groups.models")}</b>
                  <div className="chip-list expanded">
                    {selectedGroup.models.length > 0 ? (
                      selectedGroup.models.map((model) => (
                        <span className="chip" key={model}>{model}</span>
                      ))
                    ) : (
                      <span className="muted-text">{t("groups.noModels")}</span>
                    )}
                  </div>
                </div>
                <div className="drawer-section">
                  <b>{t("groups.probeResult")}</b>
                  <div className="detail-grid">
                    <span>{t("groups.checkedAt")}</span>
                    <strong>{selectedProbe?.checkedAt ?? t("groups.attr.unprobed")}</strong>
                    {/* 测试模型 + 延迟（2026-06-12 状态详情）：dim2 执行过才有真实请求的模型/延迟，
                        未执行（probe-failed / unprobeable / 未探测）显 "--" 不伪造。 */}
                    <span>{t("groups.probeModelUsed")}</span>
                    <strong>{selectedProbe?.dim2?.model ?? "--"}</strong>
                    <span>{t("groups.probeLatency")}</span>
                    <strong>{selectedProbe?.dim2 ? formatLatency(selectedProbe.dim2.latencyMs) : "--"}</strong>
                    <span>{t("groups.probeMessage")}</span>
                    <strong>{selectedProbe?.message || t("groups.noProbeMessage")}</strong>
                  </div>
                </div>
              </>
            </aside>
          ) : null}
        </div>
      </div>
      <div className="panel">
        <div className="ph">
          <b>{t("groups.integration")}</b>
          <span className="r">{t("groups.notMockSafe")}</span>
        </div>
        <div className="integration-note">
          <p>{t("groups.integrationNoteA")}</p>
          <p>{t("groups.integrationNoteB")}</p>
        </div>
      </div>
    </div>
  );
}

/**
 * 日志独立页（客户端注入入口隐藏后，主导航键位 4）。
 *
 * 结构：`SectionHeader`（标题 logs.title + tag=保留策略提示「{n} 条 / {d} 天」）+ `.toolbar`
 * （`Button variant="danger" size="sm"` 清空 → onClearEventLog + 条数文本）+ 既有 `EventLog` 组件
 * （消费 app-state/011 结构化 messageKey+params，经 formatEventMessage 按当前语言渲染）。
 * 零新原子（全复用 Button/SectionHeader/.toolbar/.panel/.log 既有体系）、零内联 style（design-handbook 红线）。
 */
export function LogsPage(props: PageProps) {
  const { state, t, locale } = props;
  // 复用 i18n 通用插值器（review 011 P2-4：免两处手工 .replace 漂移）。
  const retentionTag = formatEventMessage(locale, "logs.retentionTag", {
    n: state.watch.logMaxEntries,
    d: state.watch.logMaxAgeDays,
  });

  return (
    <div className="scroll">
      <SectionHeader title={t("logs.title")} tag={retentionTag} />
      <div className="toolbar">
        <Button variant="danger" size="sm" onClick={props.onClearEventLog}>
          {t("logs.clear")}
        </Button>
        <span>
          {state.events.length} {t("logs.count")}
        </span>
      </div>
      <EventLog events={state.events} locale={locale} t={t} />
    </div>
  );
}

/**
 * 监控调度配置区的数值边界（settings 002 → 010 节奏简化，秒口径）。
 * 全局探测频率 15–3600s 步进 15（默认 60s；探测 dim2 计费故可配、有 15s 下限防误烧）；
 * 全局超时 5–300s 步进 5（默认 60s）。额度刷新**固定 30s**（管理接口不耗模型额度）——无控件、只有说明。
 * 控件用既有 `NumberStepper` 原子（change-review P1-1 钉死）。
 */
const PROBE_INTERVAL_SECONDS = { min: 15, max: 3600, step: 15 } as const;
const WATCH_TIMEOUT_SECONDS = { min: 5, max: 300, step: 5 } as const;

/**
 * 日志保留策略控件边界（app-shell change 004 · TODO-C5）。min/max **直接 import** app-state/011 导出的
 * 校验边界（review 011 P2-5：单一真源，防控件与 withWatchConfig 校验各自漂移）；step 为 UI 本地口径。
 * 保留条数 100–10000 步进 100（默认 1000）；保留天数 1–90 步进 1（默认 7）。天/条原值写回，无单位换算。
 */
const LOG_MAX_ENTRIES_CONTROL = { ...LOG_MAX_ENTRIES_BOUNDS, step: 100 } as const;
const LOG_MAX_AGE_DAYS_CONTROL = { ...LOG_MAX_AGE_DAYS_BOUNDS, step: 1 } as const;

export function SettingsPage(props: PageProps) {
  const { state, t } = props;
  const promoUrl = defaultPromoUrl;
  const promoLabel = defaultPromoLabel;
  const themeOptions = [
    { value: "dark", label: t("settings.themeDark") },
    { value: "light", label: t("settings.themeLight") },
  ];
  const localeOptions = [
    { value: "en", label: t("settings.langEn") },
    { value: "zh", label: t("settings.langZh") },
  ];

  return (
    <div className="scroll">
      <SectionHeader title={t("settings.title")} tag={t("settings.localOnly")}>
        {t("settings.desc")}
      </SectionHeader>
      <div className="settings-grid">
        <section className="panel settings-panel">
          <div className="ph">
            <b>{t("settings.uiPreferences")}</b>
            <span className="r">{t("settings.appChrome")}</span>
          </div>
          <label>
            <span>{t("settings.theme")}</span>
            <TerminalSelect
              ariaLabel={t("settings.theme")}
              options={themeOptions}
              value={props.theme}
              onChange={(theme) => props.onThemeChange(theme as ThemeMode)}
            />
          </label>
          <label>
            <span>{t("settings.language")}</span>
            <TerminalSelect
              ariaLabel={t("settings.language")}
              options={localeOptions}
              value={props.locale}
              onChange={(locale) => props.onLocaleChange(locale as Locale)}
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={state.watch.autoStart}
              onChange={(event) => props.onUpdateWatch({ autoStart: event.target.checked })}
            />
            <span>{t("settings.autostart")}</span>
          </label>
        </section>
        <ConnectionSettings
          state={state}
          t={t}
          service={props.service}
          credential={props.credential}
        />
        <section className="panel settings-panel">
          <div className="ph">
            <b>{t("settings.deploy")}</b>
            <span className="r">{t("settings.quotaThresholds")}</span>
          </div>
          <div className="threshold-row">
            <Dot tone="red" />
            <b>{t("settings.quotaRed")}</b>
            <NumberStepper
              ariaLabel={t("settings.quotaRed")}
              min={0}
              max={state.watch.quotaThresholds.yellowUsd}
              step={1}
              value={state.watch.quotaThresholds.redUsd}
              onChange={(redUsd) =>
                props.onUpdateWatch({
                  quotaThresholds: { ...state.watch.quotaThresholds, redUsd },
                })
              }
            />
            <b>{t("settings.usd")}</b>
          </div>
          <div className="threshold-row">
            <Dot tone="amber" />
            <b>{t("settings.quotaYellow")}</b>
            <NumberStepper
              ariaLabel={t("settings.quotaYellow")}
              min={state.watch.quotaThresholds.redUsd}
              step={1}
              value={state.watch.quotaThresholds.yellowUsd}
              onChange={(yellowUsd) =>
                props.onUpdateWatch({
                  quotaThresholds: { ...state.watch.quotaThresholds, yellowUsd },
                })
              }
            />
            <b>{t("settings.usd")}</b>
          </div>
        </section>
        {/* 监控调度配置区（settings change 002-watch-retirement · TODO-C1）：监控页退役后全局读快照回路
            参数（刷新频率 / 超时）+ 恢复通知开关迁此。三项全部经既有 onUpdateWatch → app-state
            `updateWatchConfig`（变更即校验：非法值由 app-state 既有下限校验以可区分错误拒绝，本页只透传）。
            数值控件 = 既有 `NumberStepper` 原子（GroupsPage 探针频率同款，秒↔ms 换算同口径，AC-3）；
            开关 = 既有 check-row 范式（autoStart 同款）。值为运行态、不持久化（重启恢复默认，见降级文案）。 */}
        <section className="panel settings-panel">
          <div className="ph">
            <b>{t("settings.watchScheduler")}</b>
            <span className="r">{t("settings.watchSchedulerHint")}</span>
          </div>
          <label>
            <span>{t("watch.probeInterval")}</span>
            <NumberStepper
              ariaLabel={t("watch.probeInterval")}
              min={PROBE_INTERVAL_SECONDS.min}
              max={PROBE_INTERVAL_SECONDS.max}
              step={PROBE_INTERVAL_SECONDS.step}
              value={formatSeconds(state.watch.probeIntervalMs)}
              onChange={(seconds) => props.onUpdateWatch({ probeIntervalMs: seconds * 1000 })}
            />
            <b>{t("groups.probeIntervalUnit")}</b>
          </label>
          <label>
            <span>{t("watch.timeout")}</span>
            <NumberStepper
              ariaLabel={t("watch.timeout")}
              min={WATCH_TIMEOUT_SECONDS.min}
              max={WATCH_TIMEOUT_SECONDS.max}
              step={WATCH_TIMEOUT_SECONDS.step}
              value={formatSeconds(state.watch.timeoutMs)}
              onChange={(seconds) => props.onUpdateWatch({ timeoutMs: seconds * 1000 })}
            />
            <b>{t("groups.probeIntervalUnit")}</b>
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={state.watch.notifyOnRecovery}
              onChange={(event) => props.onUpdateWatch({ notifyOnRecovery: event.target.checked })}
            />
            <span>{t("watch.notifyOnRecovery")}</span>
          </label>
          {/* 降级说明（change-review P1-3 / AC-4）：值不落盘，重启后恢复默认——持久化随自动调度回路（slice D）。 */}
          <p className="settings-note">{t("settings.watchSchedulerNote")}</p>
        </section>
        {/* 日志保留策略区（app-shell change 004 · TODO-C5）：两个 NumberStepper 经 onUpdateWatch 透传
            app-state/011 校验写回（天/条原值、无秒换算）；说明文案钉「两者同时生效，先到先裁」口径。 */}
        <section className="panel settings-panel">
          <div className="ph">
            <b>{t("settings.logSection")}</b>
            <span className="r">
              {formatEventMessage(props.locale, "logs.retentionTag", {
                n: state.watch.logMaxEntries,
                d: state.watch.logMaxAgeDays,
              })}
            </span>
          </div>
          <label>
            <span>{t("settings.logMaxEntries")}</span>
            <NumberStepper
              ariaLabel={t("settings.logMaxEntries")}
              min={LOG_MAX_ENTRIES_CONTROL.min}
              max={LOG_MAX_ENTRIES_CONTROL.max}
              step={LOG_MAX_ENTRIES_CONTROL.step}
              value={state.watch.logMaxEntries}
              onChange={(logMaxEntries) => props.onUpdateWatch({ logMaxEntries })}
            />
            <b>{t("logs.count")}</b>
          </label>
          <label>
            <span>{t("settings.logMaxAgeDays")}</span>
            <NumberStepper
              ariaLabel={t("settings.logMaxAgeDays")}
              min={LOG_MAX_AGE_DAYS_CONTROL.min}
              max={LOG_MAX_AGE_DAYS_CONTROL.max}
              step={LOG_MAX_AGE_DAYS_CONTROL.step}
              value={state.watch.logMaxAgeDays}
              onChange={(logMaxAgeDays) => props.onUpdateWatch({ logMaxAgeDays })}
            />
          </label>
          <p className="settings-note">{t("settings.logRetentionNote")}</p>
        </section>
        <section className="panel settings-panel promo-panel">
          <div className="ph">
            <b>{t("settings.officialBuildLink")}</b>
            <span className="r">{t("settings.static")}</span>
          </div>
          <p>{t("settings.promoText")}</p>
          <BrandLink
            url={promoUrl}
            name={promoLabel}
            builtLabel={t("brand.builtWith")}
            builtPlacement={t("brand.builtPlacement") as "before" | "after"}
          />
        </section>
      </div>
    </div>
  );
}

/**
 * 事件日志面板（app-shell change 004 · TODO-C4）：渲染从 `event.message`（已删，app-state/011）改
 * `formatEventMessage(locale, messageKey, params)`——显示期按当前语言翻译插值，历史条目随语言切换
 * 整体跟随（缺失键回显键名防崩）。空态显 `logs.empty` 占位（不留空白面板）。
 */
export function EventLog({ events, locale, t }: { events: EventLogEntry[]; locale: Locale; t: Translator }) {
  return (
    <div className="panel">
      <div className="ph">
        <b>{t("eventLog.title")}</b>
      </div>
      <div className="log">
        {events.length === 0 ? (
          <span className="muted-text">{t("logs.empty")}</span>
        ) : (
          events.map((event) => (
            <div className="logrow" key={event.id}>
              <span className="ts">{new Date(event.at).toLocaleTimeString(localeName(locale), { hour12: false })}</span>
              <span className={`lvl ${levelTone(event.level)}`}>[{event.level.toUpperCase()}]</span>
              <span className="msg">{formatEventMessage(locale, event.messageKey, event.params)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
