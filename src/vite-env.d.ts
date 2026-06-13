/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PROMO_URL?: string;
  readonly VITE_PROMO_LABEL?: string;
  readonly VITE_TIPS_CONFIG_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
