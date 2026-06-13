import type { DeployToolState, ProbeAttribution, SummaryMetrics } from "../lib/models";
import { remainingUsdForUsage } from "../lib/quota";
import type { Translator } from "../lib/i18n";
import {
  BrandLink,
  Button,
  Dot,
  formatLatency,
  formatUsd,
  quotaToneFor,
  StatusIcon,
} from "./ui";

const groupLabelFor = (state: DeployToolState, groupId: string) =>
  state.groups.find((group) => group.id === groupId)?.label ?? groupId;

const trayStatusTone = (summary: SummaryMetrics) => {
  if (summary.connectivity.fail) return "red";
  if (summary.connectivity.warn || summary.connectivity.unknown) return "amber";
  return "green";
};

const groupAttributionView = (
  attribution: ProbeAttribution | undefined,
  t: Translator,
): { tone: "green" | "amber" | "red"; label: string } => {
  if (attribution === "healthy") return { tone: "green", label: t("groups.attr.healthy") };
  if (attribution === "probe-key-invalid") return { tone: "red", label: t("groups.attr.probeKeyInvalid") };
  // 探测通道失败（network/timeout/server）≠ key/组挂——amber，不冤判（与 Pages.attributionBadge 同口径）。
  if (attribution === "probe-failed") return { tone: "amber", label: t("groups.attr.probeFailed") };
  if (attribution === "group-route-down") return { tone: "red", label: t("groups.attr.groupRouteDown") };
  if (attribution === "unprobeable") return { tone: "amber", label: t("groups.attr.unprobeable") };
  return { tone: "amber", label: t("groups.attr.unprobed") };
};

export function TrayPanel({
  state,
  summary,
  logoUrl,
  t,
  onRefresh,
  onQuitApp,
}: {
  state: DeployToolState;
  summary: SummaryMetrics;
  logoUrl: string;
  t: Translator;
  onRefresh: () => void;
  onQuitApp: () => void;
}) {
  const watched = state.keys.filter((key) => key.watched);
  const watchedGroups = state.groups.filter((group) => state.groupWatch[group.id]?.watched);
  const promoUrl = import.meta.env.VITE_PROMO_URL ?? "https://deploy-api.com";
  const promoLabel = import.meta.env.VITE_PROMO_LABEL ?? "deploy-api";
  const brandName = t("brand.name");

  return (
    <main className="tray-shell" aria-label={brandName}>
      <header className="tray-title">
        <div className="tray-brand">
          <img src={logoUrl} alt="" />
          <span>{brandName}</span>
        </div>
        <div className="tray-title-actions">
          <Button size="sm" onClick={onRefresh} title={t("hints.refresh")} ariaLabel={t("hints.refresh")}>
            <span className="tray-refresh-glyph" aria-hidden="true">↻</span>
          </Button>
        </div>
      </header>

      <div className="tray-summary">
        <span>
          <Dot tone={trayStatusTone(summary)} />
          <b>
            {summary.connectivity.ok}/{summary.watchedGroups} {t("status.reqOk")}
          </b>
        </span>
        <StatusIcon
          paused={state.watch.paused}
          label={state.watch.paused ? t("status.paused") : t("status.live")}
        />
      </div>

      <div className="tray-scroll">
        <section className="tray-section">
          <div className="tray-section-head">
            <b>{t("overview.watchedKeys")}</b>
            <span>{watched.length} {t("common.keys")}</span>
          </div>
          <div className="tray-key-list">
            {watched.length === 0 ? (
              <div className="tray-empty">{t("common.noneYet")}</div>
            ) : (
              watched.map((key) => {
                const remainingUsd = remainingUsdForUsage(key.usage);
                const quotaTone = quotaToneFor(remainingUsd, state.watch.quotaThresholds);
                return (
                  <div className="tray-key" key={key.id}>
                    <div>
                      <strong>{key.name}</strong>
                      <span>{groupLabelFor(state, key.groupId)}</span>
                    </div>
                    <div>
                      <span className="tray-label">{t("table.remainingQuota")}</span>
                      <span className={`tray-pill ${quotaTone}`}>
                        {formatUsd(remainingUsd, t("common.unlimited"))}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="tray-section">
          <div className="tray-section-head">
            <b>{t("overview.watchedGroups")}</b>
            <span>{watchedGroups.length} {t("groups.total")}</span>
          </div>
          <div className="tray-key-list">
            {watchedGroups.length === 0 ? (
              <div className="tray-empty">{t("common.noneYet")}</div>
            ) : (
              watchedGroups.map((group) => {
                const probe = state.probeResults[group.id];
                const attribution = groupAttributionView(probe?.attribution, t);
                return (
                  <div className="tray-key" key={group.id}>
                    <div>
                      <strong>{group.label}</strong>
                    </div>
                    <div>
                      {/* 状态与延迟拆开呈现，模型仍进 tooltip。 */}
                      <div className="tray-group-health" title={probe?.dim2?.model}>
                        <span className={`tray-group-status ${attribution.tone}`}>
                          <Dot tone={attribution.tone} />
                          {attribution.label}
                        </span>
                        {probe?.dim2 ? <span className="tray-latency">{formatLatency(probe.dim2.latencyMs)}</span> : null}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      <footer className="tray-footer">
        <BrandLink
          url={promoUrl}
          name={promoLabel}
          builtLabel={t("brand.builtWith")}
          builtPlacement={t("brand.builtPlacement") as "before" | "after"}
        />
        <Button size="sm" variant="danger" onClick={onQuitApp}>{t("tray.exitApp")}</Button>
      </footer>
    </main>
  );
}
