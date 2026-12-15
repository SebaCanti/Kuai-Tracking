#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${KUAI_PORT:-3100}"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required. Install Node 18+ and retry."
  exit 1
fi

if command -v fuser >/dev/null 2>&1; then
  pids=$(fuser "${PORT}/tcp" 2>/dev/null || true)
  if [[ -n "${pids:-}" ]]; then
    echo "Stopping old process(es) on :$PORT → $pids"
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    sleep 1
  fi
fi

echo "Starting Kuai Tracking on http://127.0.0.1:${PORT}/ ..."
node server/index.js &
sleep 1
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:${PORT}/?v=276" >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:${PORT}/?v=276" || true
fi
wait
