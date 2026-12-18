/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Development only: where the Vite server proxies `/v1` and `/dashboard/api`. */
  readonly VITE_FORGE_TARGET?: string;
  /** Development only: the forge's management host name, sent as `Host` and `Origin`. */
  readonly VITE_FORGE_HOST?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
