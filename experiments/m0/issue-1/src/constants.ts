// Pinned inputs for the M0 #1 fixture. Change only deliberately and re-record evidence.

/**
 * alpine:3.22 (3.22.8) OCI index digest, resolved from Docker Hub on 2026-12-12
 * with `docker buildx imagetools inspect alpine:3.22`. linux/amd64 manifest:
 * sha256:9db2934886712d877c932e07249c75a59e6ca27adfbccc05261987a17bef2d63
 */
export const GUEST_IMAGE = "alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";

export const EXPECTED_BOXLITE_VERSION = "0.16.4";
export const EXPECTED_BUN_VERSION = "1.4.5";
