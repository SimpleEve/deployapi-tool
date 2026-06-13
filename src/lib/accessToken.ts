const AUTHORIZATION_HEADER_PREFIX = /^authorization\s*:\s*/i;
const BEARER_PREFIX = /^bearer\s+/i;

export interface AccessTokenDiagnostics {
  inputLength: number;
  normalizedLength: number;
  inputHadAuthorizationHeader: boolean;
  inputHadBearerPrefix: boolean;
  normalizedChanged: boolean;
  emptyAfterNormalize: boolean;
}

export const normalizeAccessTokenInput = (raw: string | undefined): string => {
  let token = (raw ?? "").trim();
  token = token.replace(AUTHORIZATION_HEADER_PREFIX, "").trim();
  while (BEARER_PREFIX.test(token)) {
    token = token.replace(BEARER_PREFIX, "").trim();
  }
  return token;
};

export const bearerAuthorizationHeader = (raw: string | undefined): string =>
  `Bearer ${normalizeAccessTokenInput(raw)}`;

export const describeAccessTokenInput = (raw: string | undefined): AccessTokenDiagnostics => {
  const input = raw ?? "";
  const trimmed = input.trim();
  const withoutAuthorizationHeader = trimmed.replace(AUTHORIZATION_HEADER_PREFIX, "").trim();
  const normalized = normalizeAccessTokenInput(raw);
  return {
    inputLength: trimmed.length,
    normalizedLength: normalized.length,
    inputHadAuthorizationHeader: AUTHORIZATION_HEADER_PREFIX.test(trimmed),
    inputHadBearerPrefix: BEARER_PREFIX.test(withoutAuthorizationHeader),
    normalizedChanged: trimmed !== normalized,
    emptyAfterNormalize: normalized.length === 0,
  };
};
