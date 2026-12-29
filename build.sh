#!/bin/sh
set -eu
cd "$(dirname "$0")"

PINNED_BLOOD=""

if [ -z "${BLOOD_BIN:-}" ]; then
  if [ -x "$PINNED_BLOOD" ]; then
    BLOOD_BIN="$PINNED_BLOOD"
  elif command -v blood >/dev/null 2>&1; then
    BLOOD_BIN="$(command -v blood)"
  fi
fi

if [ -z "${BLOOD_BIN:-}" ] || [ ! -x "$BLOOD_BIN" ]; then
  echo "error: Blood compiler not found. Set BLOOD_BIN to a Blood 0.0.23 binary." >&2
  exit 1
fi

exec "$BLOOD_BIN" build locust.main -o "$PWD/locust"
