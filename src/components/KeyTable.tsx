import type {
  DeployToolState,
  GroupSnapshot,
  KeySnapshot,
  KeyValidityStatus,
} from "../lib/models";
import type { Locale, Translator } from "../lib/i18n";
import { remainingUsdForUsage, usedUsdForUsage } from "../lib/quota";
import { Button, formatUsd, IconToggle, keyValidityTone, QuotaMeter, StatusBadge } from "./ui";

const localeName = (locale: Locale) => (locale === "zh" ? "zh-CN" : "en-US");
const isSameLabel = (a: string, b: string) => a.trim() === b.trim();

const formatTime = (iso: string | undefined, locale: Locale, t: Translator, fallback = t("common.pending")) =>
  iso ? new Date(iso).toLocaleTimeString(localeName(locale), { hour12: false }) : fallback;

/**
 * key 有效性 status → 文字标签（既有映射收口为单一真源；app-shell change 002-watch-retirement · TODO-C2
 * 导出供 Overview 额度关注表「最近有效性」列复用——状态不只靠颜色，必带文字标签）。
 */
export const keyValidityLabelFor = (status: KeyValidityStatus, t: Translator) => {
  if (status === "valid") return t("table.valid");
  if (status === "unknown") return t("table.notChecked");
  if (status === "disabled") return t("table.disabled");
  if (status === "expired") return t("table.expired");
  return t("table.quotaExceeded");
};

const validityLabel = (key: KeySnapshot, t: Translator) =>
  keyValidityLabelFor(key.health.keyValidity.status, t);

const validityDetail = (key: KeySnapshot, t: Translator) => {
  const status = key.health.keyValidity.status;
  if (status === "valid") return t("table.keyReady");
  if (status === "disabled") return t("table.keyRejected");
  if (status === "expired") return t("table.keyExpired");
  if (status === "quota_exceeded") return t("table.keyQuotaExceeded");
  return t("table.keyNotChecked");
};

export function KeyTable({
  keys,
  groups,
  state,
  compact = false,
  onToggleWatch,
  onTestKey,
  locale,
  t,
}: {
  keys: KeySnapshot[];
  groups: GroupSnapshot[];
  state: DeployToolState;
  compact?: boolean;
  onToggleWatch: (keyId: string) => void;
  /** 返回 Promise 时 `Button` 原子自动进入等待态（沙漏 + 禁点）。 */
  onTestKey: (keyId: string) => void | Promise<unknown>;
  locale: Locale;
  t: Translator;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{t("groups.watch")}</th>
            <th>{t("table.key")}</th>
            <th>{t("table.group")}</th>
            <th>{t("table.keyValid")}</th>
            <th>{t("table.quota")}</th>
            {!compact ? <th>{t("table.used")}</th> : null}
            <th>{t("table.act")}</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((key) => {
            const group = groups.find((item) => item.id === key.groupId);
            const groupLabel = group?.label ?? key.groupId;
            const showGroupId = !isSameLabel(groupLabel, key.groupId);
            return (
            <tr key={key.id}>
              <td>
                <IconToggle
                  variant="star"
                  active={key.watched}
                  ariaLabel={key.watched ? t("table.unwatchKey") : t("table.watchKey")}
                  label={key.watched ? t("groups.watched") : t("groups.notWatched")}
                  onToggle={() => onToggleWatch(key.id)}
                />
              </td>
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
              {/* 「真实请求」列退役（2026-06-12 收口第二步）：分组连通展示唯一归分组
                  （GroupsPage / Overview 关注分组 / 托盘分组列表，含模型+延迟详情）。 */}
              <td>
                <StatusBadge tone={keyValidityTone(key.health.keyValidity.status)} label={validityLabel(key, t)} />
                {!compact ? <span className="ksub">{validityDetail(key, t)}</span> : null}
              </td>
              <td>
                <QuotaMeter
                  remainingUsd={remainingUsdForUsage(key.usage)}
                  thresholds={state.watch.quotaThresholds}
                  unlimitedLabel={t("common.unlimited")}
                />
              </td>
              {!compact ? (
                <td>
                  {/* 「已用」改显累计已用美元（2026-06-12 fix：原 usedToday 在 normalizeKey 恒为 0——
                      token 列表端点无 per-key 每日维度；used_quota 是真数据，与额度列剩余美元对称）。 */}
                  <span className="usage">{formatUsd(usedUsdForUsage(key.usage))}</span>
                  <span className="ksub">{t("table.last")} {formatTime(key.lastAccessAt, locale, t, t("common.noneYet"))}</span>
                </td>
              ) : null}
              <td>
                <div className="row-actions">
                  <Button onClick={() => onTestKey(key.id)} title={t("table.testKey")}>
                    <span className="btn-ico" aria-hidden="true">#</span>
                    {t("table.keyAction")}
                  </Button>
                </div>
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
