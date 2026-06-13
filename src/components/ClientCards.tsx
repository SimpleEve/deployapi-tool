import type { ClientKind, ClientProfile, DeployToolState, KeySnapshot, ServerProfile } from "../lib/models";
import type { PlatformConfigPaths } from "../lib/platformPaths";
import type { Locale, Translator } from "../lib/i18n";
import { Button, Dot, StatusBadge, TerminalSelect, formatLatency, groupRequestTone } from "./ui";

const clientLabel = (client: ClientKind) => (client === "claude" ? "Claude Code" : "Codex");

const clientStatus = (client: ClientProfile, t: Translator) => {
  if (!client.appliedTokenId) return t("client.ready");
  return client.restartRequired ? t("client.restart") : t("client.applied");
};

const localeName = (locale: Locale) => (locale === "zh" ? "zh-CN" : "en-US");

const DEPLOY_API_PROVIDER = "deploy-api";
const DEPLOY_API_KEY_ENV = "DEPLOY_API_API_KEY";
const DEPLOY_API_PROVIDER_HEADER = `[model_providers.${DEPLOY_API_PROVIDER}]`;

const formatDateTime = (iso: string | undefined, locale: Locale, t: Translator) =>
  iso ? new Date(iso).toLocaleString(localeName(locale), { hour12: false }) : t("common.notApplied");

const configPreview = (
  client: ClientProfile,
  key: KeySnapshot | undefined,
  baseUrl: string,
  t: Translator,
) => {
  const keyName = key?.name ?? t("client.selectKeyPlaceholder");
  if (client.client === "claude") {
    return (
      <>
        <span className="key">ANTHROPIC_BASE_URL</span>=<span className="val">{baseUrl}</span>
        {"\n"}
        <span className="key">ANTHROPIC_AUTH_TOKEN</span>=<span className="val">{keyName}</span>
      </>
    );
  }

  return (
    <>
      <span className="cm">{DEPLOY_API_PROVIDER_HEADER}</span>
      {"\n"}
      <span className="key">base_url</span> = <span className="val">"{baseUrl.replace(/\/+$/, "")}/v1"</span>
      {"\n"}
      <span className="key">api_key_env_var</span> = <span className="val">"{DEPLOY_API_KEY_ENV}"</span>
      {"\n"}
      <span className="key">selected_key</span> = <span className="val">"{keyName}"</span>
    </>
  );
};

export function ClientCards({
  state,
  paths,
  compact = false,
  onApplyClient,
  onTestRequest,
  onUpdateServer,
  locale,
  t,
}: {
  state: DeployToolState;
  paths: PlatformConfigPaths;
  compact?: boolean;
  onApplyClient: (kind: ClientKind, keyId: string) => void;
  onTestRequest: (keyId: string) => void | Promise<unknown>;
  onUpdateServer: (patch: Partial<ServerProfile>) => void;
  locale: Locale;
  t: Translator;
}) {
  const clients = Object.values(state.clients);

  return (
    <div className={compact ? "clients compact" : "clients"}>
      {clients.map((client) => {
        const applied = state.keys.find((key) => key.id === client.appliedTokenId) ?? state.keys[0];
        const status = clientStatus(client, t);
        const tone = client.restartRequired ? "amber" : client.appliedTokenId ? "green" : "cyan";
        // 徽章语义基于布尔状态判定，不比较已翻译字符串（中文下 "需重启" !== "RESTART" 会误配，V2）。
        const badgeTone = client.restartRequired ? "warn" : "ok";
        const backupCount = state.backups.filter((backup) => backup.client === client.client).length;
        const keyOptions = state.keys.map((key) => ({ value: key.id, label: key.name }));
        const groupRequest = applied?.health.groupRequest;

        return (
          <section className="cli" key={client.client}>
            <div className="ct">
              <Dot tone={tone} />
              <b>{clientLabel(client.client)}</b>
              <span className={`badge ${badgeTone}`}>{status}</span>
            </div>
            <div className="conf">{configPreview(client, applied, state.server.baseUrl, t)}</div>
            <div className="cmeta">
              {client.configPath} | {formatDateTime(client.lastAppliedAt, locale, t)} | {t("client.backups")} {backupCount}
            </div>
            {!compact ? (
              <>
                <div className="client-row">
                  <label>
                    <span>{t("client.activeKey")}</span>
                    <TerminalSelect
                      ariaLabel={`${clientLabel(client.client)} ${t("client.activeKey")}`}
                      options={keyOptions}
                      value={applied?.id ?? ""}
                      onChange={(keyId) => onApplyClient(client.client, keyId)}
                    />
                  </label>
                  <label>
                    <span>{t("settings.baseUrl")}</span>
                    <input
                      aria-label={t("settings.baseUrl")}
                      value={state.server.baseUrl}
                      onChange={(event) => onUpdateServer({ baseUrl: event.currentTarget.value })}
                    />
                  </label>
                </div>
                <div className="cmeta">
                  {client.client === "claude"
                    ? t("client.backupFirst")
                    : `${t("client.protectedLoginCache")}: ${paths.codex.authCachePath}`}
                </div>
              </>
            ) : null}
            <div className="cbtns">
              <Button
                variant="go"
                disabled={!applied}
                onClick={() => (applied ? onApplyClient(client.client, applied.id) : undefined)}
              >
                {t("client.apply")}
              </Button>
              <Button
                disabled={!applied}
                onClick={() => (applied ? onTestRequest(applied.id) : undefined)}
              >
                {t("client.testGroup")}
              </Button>
            </div>
            {groupRequest ? (
              <div className="client-probe-status" aria-live="polite">
                <StatusBadge tone={groupRequestTone(groupRequest.status)} label={groupRequest.status} />
                <span className="client-probe-group">{groupRequest.groupId || applied?.groupId}</span>
                <span>
                  {groupRequest.checkedAt
                    ? formatDateTime(groupRequest.checkedAt, locale, t)
                    : t("table.notChecked")}
                </span>
                {groupRequest.latencyMs !== undefined ? <span>{formatLatency(groupRequest.latencyMs)}</span> : null}
                <strong>{groupRequest.message || t("groups.noProbeMessage")}</strong>
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
