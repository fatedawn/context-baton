#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
export CONTEXT_BATON_AUTO_ARCHIVE="${CONTEXT_BATON_AUTO_ARCHIVE:-1}"

if ! command -v node >/dev/null 2>&1; then
  echo "[context-baton] Node.js >= 20 is required. Install it and re-run." >&2
  exit 1
fi

if [ "$CONTEXT_BATON_AUTO_ARCHIVE" = "0" ]; then
  echo "[context-baton] Safe auto-archive/export is OFF (CONTEXT_BATON_AUTO_ARCHIVE=0)."
else
  echo "[context-baton] Safe auto-archive/export is ON by default (PID-verified, redacted-only). Turn off with --no-auto-archive or CONTEXT_BATON_AUTO_ARCHIVE=0."
fi

if [ "$#" -eq 0 ]; then
  exec node "$SCRIPT_DIR/bin/context-baton.mjs" demo
fi

exec node "$SCRIPT_DIR/bin/context-baton.mjs" "$@"
