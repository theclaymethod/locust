#!/bin/sh
set -eu

BLOOD_BIN=$(command -v "${BLOOD_BIN:-blood}") || {
  echo "Blood compiler not found. Set BLOOD_BIN or put blood on PATH." >&2
  exit 1
}
case "$BLOOD_BIN" in
  /*) ;;
  *) BLOOD_BIN="$PWD/$BLOOD_BIN" ;;
esac
case "$("$BLOOD_BIN" --version)" in
  "blood 0.0.27"|"blood 0.0.27 "*) ;;
  *) echo "Set BLOOD_BIN to a Blood 0.0.27 compiler." >&2; exit 1 ;;
esac

cd "$(dirname "$0")/.."
mkdir -p .scratch
stage=$(mktemp -d "$PWD/.scratch/build.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$stage/src"
cp package.blood "$stage/"
cp src/*.blood "$stage/src/"
(cd "$stage" && "$BLOOD_BIN" build locust.main -o "$stage/locust")
mv -f "$stage/locust" "${LOCUST_OUTPUT:-$PWD/locust}"
