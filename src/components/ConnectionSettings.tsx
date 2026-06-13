/**
 * 连接配置区（settings change 001-bootstrap-connection-credential · TODO-S2/S3/S4/C1）。
 *
 * **feature 组合，非新原子**——只 import `ui.tsx` 既有原子（`Panel`/`Field`/`ReadonlyField`/`Button`/
 * `StatusBadge`/`Dot`）+ 设计 token，零内联一次性原子、零硬编码、变体走 prop。
 *
 * 薄壳：全部 logic-bearing 行为下沉 `lib/settingsConnection.ts`（纯函数 + 可注入编排），
 * 本组件只持有受控表单 state + 把纯函数产物渲染成原子组合。
 *
 * **fork A（总控裁定）**：「校验连接」= 表单层串 `credentialStore.store`（落存得 ref、明文用毕即弃）→
 * `updateServerProfile`（**只交 secretRef**）→ `loadFromServer`（探活）。app-state 永不接触明文。
 *
 * **安全（AC-L2）**：Access Token 明文仅存于本组件 `tokenDraft` 本地 state + `store` 入参一瞬；
 * 显示态用 `ReadonlyField masked` 打码（**不取 `accessTokenRef` 当明文回显**）、无 reveal/copy；
 * 校验成功 / 落存成功后立即清 `tokenDraft` + 复位 `tokenEdited`；交 app-state / 上抛 props 的绝无明文。
 */

import { useEffect, useMemo, useState } from "react";
import { credentialStore as defaultCredentialStore } from "../lib/credentialStore";
import type { CredentialStore, ProbeResult, SecretErrorKind } from "../lib/credentialStore";
import { isSecureRef } from "../lib/credentialStore";
import type { I18nKey, Translator } from "../lib/i18n";
import type { DeployToolState } from "../lib/models";
import type { DeployToolStateService } from "../lib/stateService";
import {
  buildVerifyResultView,
  mapCredentialStatus,
  MASKED_TOKEN_PLACEHOLDER,
  saveAccessTokenFromForm,
  validateBaseUrl,
  verifyConnectionFromForm,
  type CredentialStatusView,
  type VerifyResultStatus,
} from "../lib/settingsConnection";
import { Button, Field, formatUsd, Panel, ReadonlyField, StatusBadge } from "./ui";

/** 注入句柄（默认真实单例；测试/调用方注入替身——但本组件主测在 settingsConnection.test 的纯逻辑层）。 */
export type ConnectionCredentialHandle = Pick<CredentialStore, "store" | "resolve" | "probe" | "exists">;
export type ConnectionServiceHandle = Pick<
  DeployToolStateService,
  "updateServerProfile" | "loadFromServer"
>;

export interface ConnectionSettingsProps {
  state: DeployToolState;
  t: Translator;
  /** app-state 句柄（写连接档 + 探活）。默认由 App 注入真实 service。 */
  service: ConnectionServiceHandle;
  /** 凭据存储句柄。默认真实 `credentialStore` 单例。 */
  credential?: ConnectionCredentialHandle;
}

export function ConnectionSettings({
  state,
  t,
  service,
  credential = defaultCredentialStore,
}: ConnectionSettingsProps) {
  const server = state.server;

  // 受控表单 state（TODO-S2）。baseUrl/userId 初值取 server；tokenDraft 仅编辑态明文（初值空）。
  const [baseUrl, setBaseUrl] = useState(server.baseUrl);
  const [userId, setUserId] = useState(server.userId);
  const [tokenDraft, setTokenDraft] = useState("");
  const [tokenEditing, setTokenEditing] = useState(false);
  const [tokenEdited, setTokenEdited] = useState(false);
  const [baseUrlErrorKey, setBaseUrlErrorKey] = useState<I18nKey | null>(null);

  // 校验 / 凭据状态 state（TODO-S3/S4）。
  const [verifyStatus, setVerifyStatus] = useState<VerifyResultStatus>("idle");
  const [savingToken, setSavingToken] = useState(false);
  const [storeErrorKind, setStoreErrorKind] = useState<SecretErrorKind | undefined>(undefined);
  const [lastCredErrorKind, setLastCredErrorKind] = useState<SecretErrorKind | undefined>(undefined);
  const [probe, setProbe] = useState<ProbeResult | undefined>(undefined);
  const [stored, setStored] = useState(false);

  // 挂载时探测凭据存储后端 + 落存态（不触表单）。token 显示态恒打码，绝不解析明文。
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const probeResult = await credential.probe();
        if (alive) setProbe(probeResult);
      } catch {
        // probe 失败时下方 mapCredentialStatus 走 unknown 路径（不阻断页面）。
        if (alive) setProbe(undefined);
      }
      // 仅当 accessTokenRef 是合法 secure ref 时探 exists（不触明文）。
      if (isSecureRef(server.accessTokenRef)) {
        try {
          const ex = await credential.exists(server.accessTokenRef);
          if (alive) {
            setStored(ex);
            setLastCredErrorKind(undefined);
          }
        } catch (error) {
          if (alive) {
            setStored(false);
            setLastCredErrorKind(secretErrorKind(error));
          }
        }
      } else if (alive) {
        setStored(false);
      }
    })();
    return () => {
      alive = false;
    };
    // server.accessTokenRef 变化（落存新 ref）时重探。
  }, [credential, server.accessTokenRef]);

  const credStatus: CredentialStatusView = useMemo(
    () => mapCredentialStatus({ probe, stored, lastErrorKind: lastCredErrorKind ?? storeErrorKind }),
    [probe, stored, lastCredErrorKind, storeErrorKind],
  );

  const resultView = useMemo(
    () =>
      buildVerifyResultView({
        status: verifyStatus,
        storeErrorKind,
        server: { lastVerifiedAt: server.lastVerifiedAt },
        loadError: state.lastLoadError,
        balance: state.balance,
      }),
    [verifyStatus, storeErrorKind, server.lastVerifiedAt, state.lastLoadError, state.balance],
  );

  const verifying = verifyStatus === "verifying";
  const busy = verifying || savingToken;

  const beginEditToken = () => {
    setTokenEditing(true);
  };

  const cancelEditToken = () => {
    setTokenDraft("");
    setTokenEdited(false);
    setTokenEditing(false);
  };

  const onTokenInput = (value: string) => {
    setTokenDraft(value);
    setTokenEdited(true);
  };

  const onBaseUrlBlur = () => {
    const result = validateBaseUrl(baseUrl);
    setBaseUrlErrorKey(result.ok ? null : result.messageKey);
  };

  const handleSaveToken = async () => {
    const urlCheck = validateBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      setBaseUrlErrorKey(urlCheck.messageKey);
      return;
    }
    setBaseUrlErrorKey(null);

    if (credStatus.blocksStore) {
      const blockKind: SecretErrorKind = credStatus.kind === "denied" ? "denied" : "unavailable";
      setStoreErrorKind(blockKind);
      setLastCredErrorKind(blockKind);
      setVerifyStatus("store-failed");
      return;
    }

    setSavingToken(true);
    setStoreErrorKind(undefined);
    try {
      const result = await saveAccessTokenFromForm({
        baseUrl: baseUrl.trim(),
        userId: userId.trim(),
        plaintextToken: tokenDraft,
        blocksStore: credStatus.blocksStore,
        blockedStoreErrorKind: credStatus.kind === "denied" ? "denied" : "unavailable",
        credential,
        service,
      });

      if (result.outcome === "token-saved") {
        setTokenDraft("");
        setTokenEdited(false);
        setTokenEditing(false);
        setStored(true);
        setStoreErrorKind(undefined);
        setLastCredErrorKind(undefined);
        setVerifyStatus("token-saved");
        return;
      }

      if (result.outcome === "store-failed") {
        setStoreErrorKind(result.storeErrorKind);
        setLastCredErrorKind(result.storeErrorKind);
        setVerifyStatus("store-failed");
        return;
      }

      setVerifyStatus("needs-token");
    } finally {
      setSavingToken(false);
    }
  };

  const handleVerify = async () => {
    // (1) Base URL 本地预校验——不过则内联错误、不发任何下游（AC-3）。
    const urlCheck = validateBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      setBaseUrlErrorKey(urlCheck.messageKey);
      return;
    }
    setBaseUrlErrorKey(null);

    // (1b) 引导态：没填新 token 且 keychain 确实没落存（absent，存储健康）→
    //      **不调** verifyConnectionFromForm/loadFromServer，直接置 needs-token 引导，
    //      避免拿悬空 secretRef 探活 → not_found 天书（真实用户踩坑）。
    //      限定 credStatus.kind === "absent"：存储不可用/被拒/invalid_ref 等错误态
    //      交由其自身 credStatus 呈现，不被本引导覆盖。
    if (!tokenEdited && credStatus.kind === "absent") {
      setVerifyStatus("needs-token");
      return;
    }

    setVerifyStatus("verifying");
    setStoreErrorKind(undefined);

    const result = await verifyConnectionFromForm({
      baseUrl: baseUrl.trim(),
      userId: userId.trim(),
      plaintextToken: tokenEdited ? tokenDraft : undefined,
      tokenEdited,
      existingSecretRef: server.accessTokenRef,
      // 防御纵深（AC-7）：把「凭据状态是否阻断落存」下沉给编排函数兜底——
      // 即便上方组件级拦截未命中，纯函数也绝不向不可用/被拒的存储落存。
      blocksStore: credStatus.blocksStore,
      blockedStoreErrorKind: credStatus.kind === "denied" ? "denied" : "unavailable",
      credential,
      service,
    });

    if (result.outcome === "store-failed") {
      setStoreErrorKind(result.storeErrorKind);
      setLastCredErrorKind(result.storeErrorKind);
      setVerifyStatus("store-failed");
      return;
    }

    setVerifyStatus(result.outcome);
  };

  const lastVerifiedDisplay = resultView.lastVerifiedAt
    ? new Date(resultView.lastVerifiedAt).toLocaleString()
    : t("settings.neverVerified");

  return (
    <Panel title={t("settings.connection")} hint={t("settings.localOnly")}>
      <Field
        id="conn-base-url"
        label={t("settings.baseUrl")}
        value={baseUrl}
        onChange={setBaseUrl}
        onBlur={onBaseUrlBlur}
        ariaLabel={t("settings.baseUrl")}
        autoComplete="off"
        error={baseUrlErrorKey ? t(baseUrlErrorKey) : undefined}
      />
      <Field
        id="conn-user-id"
        label={t("settings.userId")}
        value={userId}
        onChange={setUserId}
        ariaLabel={t("settings.userId")}
        autoComplete="off"
      />

      {/*
        Token 字段三分叉（修 token UX 误导）：
         · editing 或「未落存且存储健康」(absent) → **直接渲染输入框**，让用户直接填——
           absent 态不再假装有 token（不显 •••• + 需点「替换令牌」）；标签清晰区分（accessToken / tokenNotSet）。
         · stored（真落存）→ 打码 •••• 占位 + 「替换令牌」+ hint（安全铁律：绝不回显真实 token）。
         · 存储不可用/被拒/invalid_ref 等错误态 → 维持打码只读 + 「替换令牌」，
           具体诊断与引导由下方凭据存储状态区（credStatus）呈现，不被本分叉覆盖。
      */}
      {tokenEditing || tokenEdited || credStatus.kind === "absent" ? (
        <>
          <Field
            id="conn-access-token"
            label={tokenEditing || tokenEdited ? t("settings.accessToken") : t("settings.tokenNotSet")}
            value={tokenDraft}
            onChange={onTokenInput}
            type="password"
            placeholder={t("settings.tokenPlaceholder")}
            ariaLabel={t("settings.accessToken")}
            autoComplete="new-password"
          />
          {tokenEditing || tokenEdited ? (
            <div className="conn-actions">
              {tokenEdited ? (
                <Button variant="go" onClick={() => void handleSaveToken()} disabled={busy} loading={savingToken}>
                  {t("settings.saveToken")}
                </Button>
              ) : null}
              {tokenEditing ? (
                <Button onClick={cancelEditToken} disabled={busy}>
                  {t("settings.cancelEditToken")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <ReadonlyField label={t("settings.accessToken")} value={MASKED_TOKEN_PLACEHOLDER} masked />
          <div className="conn-actions">
            <Button onClick={beginEditToken}>
              {t("settings.editToken")}
            </Button>
            <span className="conn-meta">{t("settings.accessTokenHint")}</span>
          </div>
        </>
      )}

      <div className="conn-actions">
        <Button variant="go" onClick={() => void handleVerify()} disabled={busy} loading={verifying}>
          {verifying ? t("settings.verifying") : t("settings.verify")}
        </Button>
        <span className="conn-meta">
          {t("settings.lastVerified")}: {lastVerifiedDisplay}
        </span>
      </div>

      {/* 校验结果呈现（TODO-S4）——全状态带文字标签，不清表单。 */}
      {verifyStatus !== "idle" ? (
        <div className="conn-block">
          <div className="conn-head">
            <StatusBadge tone={resultView.tone} label={t(resultView.labelKey)} />
            {resultView.balance ? (
              <span className="conn-meta">
                {t("settings.verifyBalance")}: {formatUsd(resultView.balance.remainingUsd, t("common.unlimited"))} |{" "}
                {t("settings.verifyGroup")}: {resultView.balance.currentGroup}
              </span>
            ) : null}
          </div>
          {resultView.guidanceKey ? (
            <span className="conn-guidance">{t(resultView.guidanceKey)}</span>
          ) : null}
          {resultView.errorLabelKey ? (
            <div className="conn-head">
              <StatusBadge tone="red" label={t(resultView.errorLabelKey)} />
              {resultView.errorGuidanceKey ? (
                <span className="conn-guidance">{t(resultView.errorGuidanceKey)}</span>
              ) : null}
            </div>
          ) : null}
          {resultView.detail ? <p className="conn-message">{resultView.detail}</p> : null}
        </div>
      ) : null}

      {/* 凭据存储状态区（TODO-S3）——G6 矩阵、只读、文字标签、无 reveal/copy。 */}
      <div className="conn-block">
        <div className="conn-head">
          <span>{t("settings.credStore")}:</span>
          <StatusBadge
            tone={credStatus.tone}
            label={
              credStatus.kind === "stored"
                ? `${t("settings.credStored").replace("{backend}", t(credStatus.backendLabelKey))}`
                : t(credStatus.labelKey)
            }
          />
        </div>
        <span className="conn-meta">
          {t("settings.credBackend")}: {t(credStatus.backendLabelKey)}
        </span>
        {credStatus.guidanceKey && credStatus.kind !== "absent" ? (
          <span className="conn-guidance">{t(credStatus.guidanceKey)}</span>
        ) : null}
      </div>
    </Panel>
  );
}

/** 从抛出的错误里取 credential-store kind；否则 unknown。 */
function secretErrorKind(error: unknown): SecretErrorKind {
  if (
    error &&
    typeof error === "object" &&
    "kind" in error &&
    typeof (error as { kind: unknown }).kind === "string"
  ) {
    const kind = (error as { kind: string }).kind;
    if (
      kind === "unavailable" ||
      kind === "not_found" ||
      kind === "invalid_ref" ||
      kind === "denied" ||
      kind === "unknown"
    ) {
      return kind;
    }
  }
  return "unknown";
}
