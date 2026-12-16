#!/usr/bin/env bash
# Build just the first-party Elysia artifact needed by the focused preview recovery check.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
fixture_src="$repo/packages/hosting/fixtures/elysia/src"
temporary_source="$fixture_src/server.preview-recovery.ts"
output="$repo/packages/hosting/fixtures/out/elysia-preview-recovery"

if [[ ! -d "$repo/packages/hosting/fixtures/elysia/node_modules/elysia" ]]; then
  echo "missing Elysia fixture dependency; run bun install --cwd packages/hosting/fixtures/elysia --frozen-lockfile" >&2
  exit 2
fi
if [[ -e "$temporary_source" ]]; then
  echo "refusing to overwrite existing fixture source: $temporary_source" >&2
  exit 2
fi

cleanup() {
  rm -f -- "$temporary_source"
}
trap cleanup EXIT

sed 's/__MARKER__/preview-recovery-v1/' "$fixture_src/server.ts" > "$temporary_source"
mkdir -p "$output/server" "$output/.manyforge"
bun build "$temporary_source" --target=bun --outfile "$output/server/entry.mjs"
cat > "$output/.manyforge/runtime.json" <<'JSON'
{"schema":1,"kind":"elysia","runtime":"bun-1.4.5","entry":"server/entry.mjs","health":{"path":"/healthz","timeoutSeconds":30},"env":{"required":[],"optional":["FIXTURE_GREETING","FIXTURE_SECRET"]}}
JSON
printf 'Built focused Elysia artifact: %s\n' "$output"
