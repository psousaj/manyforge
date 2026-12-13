#!/usr/bin/env bash
# Fetches the pinned Caddy release for the opt-in TLS integration test and prints the binary path.
# The archive is verified against the SHA-512 recorded here (taken from the release's own
# caddy_<version>_checksums.txt; see docs/distribution.md) before anything is extracted. Nothing is
# installed system-wide. The extracted binary is also pinned by SHA-256, and that check runs on
# every invocation, cached or not, before the binary is ever executed; a mismatch is refused (the
# cache is left in place for inspection, remove it deliberately).
set -euo pipefail

VERSION="2.11.9"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    ARCH="amd64"
    BIN_SHA256="a563843e11cbce39c557bd429ebb787d56f49d51d9bbb3292cd9b36b37a60cdf"
    SHA512="0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75"
    ;;
  Linux-aarch64 | Linux-arm64)
    ARCH="arm64"
    BIN_SHA256="762d7763ed8e303d50bf11fb0274627266907ea8c170720d7d9a6fd0b9bf5c65"
    SHA512="9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0"
    ;;
  *)
    echo "unsupported platform: $(uname -s)-$(uname -m)" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${ROOT}/.cache/caddy/${VERSION}"
BIN="${DEST}/caddy"

verify_binary() {
  echo "${BIN_SHA256}  ${BIN}" | sha256sum --check --status
}

if [[ -e "${BIN}" || -L "${BIN}" ]]; then
  if [[ -L "${BIN}" || ! -f "${BIN}" ]] || ! verify_binary; then
    echo "cached ${BIN} does not match the pinned SHA-256; refusing to use it (remove ${DEST} to fetch again)" >&2
    exit 1
  fi
  "${BIN}" version | grep -q "^v${VERSION} " || { echo "unexpected caddy version" >&2; exit 1; }
  echo "${BIN}"
  exit 0
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
ARCHIVE="caddy_${VERSION}_linux_${ARCH}.tar.gz"
curl -fsSL --proto '=https' --tlsv1.2 -o "${WORK}/${ARCHIVE}" \
  "https://github.com/caddyserver/caddy/releases/download/v${VERSION}/${ARCHIVE}"
echo "${SHA512}  ${WORK}/${ARCHIVE}" | sha512sum --check --status || {
  echo "checksum mismatch for ${ARCHIVE}; refusing to use it" >&2
  exit 1
}
mkdir -p "${DEST}"
tar -xzf "${WORK}/${ARCHIVE}" -C "${DEST}" caddy
chmod 0755 "${BIN}"
verify_binary || { echo "extracted binary does not match the pinned SHA-256; removing it" >&2; rm -f "${BIN}"; exit 1; }
"${BIN}" version | grep -q "^v${VERSION} " || { echo "unexpected caddy version" >&2; exit 1; }
echo "${BIN}"
