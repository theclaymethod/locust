#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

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

case "$BLOOD_BIN" in
  /*) ;;
  *) BLOOD_BIN="$PWD/$BLOOD_BIN" ;;
esac
mkdir -p .scratch
stage=$(mktemp -d "$PWD/.scratch/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$stage/src"
cp package.blood "$stage/"
cp src/*.blood "$stage/src/"
(cd "$stage" && "$BLOOD_BIN" build locust.main -o "$stage/locust")
mv -f "$stage/locust" "${LOCUST_OUTPUT:-$PWD/locust}"
