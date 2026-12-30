#!/bin/sh
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/skills/locust"

for dest in "$HOME/.agents/skills/locust" "$HOME/.gemini/config/skills/locust"; do
  mkdir -p "$(dirname "$dest")"
  ln -sfn "$SRC" "$dest"
  printf 'Installed %s -> %s\n' "$dest" "$SRC"
done
