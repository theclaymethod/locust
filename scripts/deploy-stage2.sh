#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORKER_DIR="$ROOT_DIR/worker"
WRANGLER="$WORKER_DIR/node_modules/.bin/wrangler"
TSC="$WORKER_DIR/node_modules/.bin/tsc"

MODE="${1-deploy}"
if (( $# > 1 )) || [[ "$MODE" != "deploy" && "$MODE" != "--check" && "$MODE" != "-h" && "$MODE" != "--help" ]]; then
  echo "usage: $0 [deploy|--check]" >&2
  exit 2
fi

if [[ "$MODE" == "-h" || "$MODE" == "--help" ]]; then
  cat <<'EOF'
usage: scripts/deploy-stage2.sh [deploy|--check]

Prepares and deploys the Stage 2 Locust Cloudflare Worker (worker/) with its
SQLite Durable Object (BoardDO). Never stores or commits LOCUST_TOKEN.

Options:
  --check   Read-only preflight: typecheck, wrangler whoami, wrangler deploy --dry-run
EOF
  exit 0
fi

if [[ ! -x "$WRANGLER" || ! -x "$TSC" ]]; then
  echo "error: worker dependencies not installed. Run: (cd worker && pnpm install)" >&2
  exit 1
fi

echo "==> Typechecking worker/..."
(cd "$WORKER_DIR" && "$TSC" --noEmit)

echo "==> Checking Cloudflare authentication..."
(cd "$WORKER_DIR" && "$WRANGLER" whoami)

echo "==> Running read-only bundle & DO migration dry-run..."
(cd "$WORKER_DIR" && "$WRANGLER" deploy --dry-run)

if [[ "$MODE" == "--check" ]]; then
  echo "OK: Stage 2 worker is ready for deploy (run scripts/deploy-stage2.sh to set LOCUST_TOKEN and deploy)."
  exit 0
fi

echo ""
echo "WARNING: Without LOCUST_TOKEN the Worker answers every request except /health with HTTP 503."
prompt() {
  if ! read -r -p "$1" "$2"; then
    echo "Aborted: confirmation input closed." >&2
    exit 1
  fi
}

prompt "Set or rotate LOCUST_TOKEN secret now via 'wrangler secret put LOCUST_TOKEN'? [Y/n] " SET_SECRET
SET_SECRET="${SET_SECRET:-Y}"

if [[ ! "$SET_SECRET" =~ ^([Yy]([Ee][Ss])?|[Nn][Oo]?)$ ]]; then
  echo "Aborted: expected yes or no for secret setup." >&2
  exit 2
fi
if [[ "$SET_SECRET" =~ ^[Yy] ]]; then
  echo "Tip: generate a 32-byte token locally with: openssl rand -hex 32"
  (cd "$WORKER_DIR" && "$WRANGLER" secret put LOCUST_TOKEN)
fi

prompt "Proceed with live 'wrangler deploy' for locust-worker? [y/N] " CONFIRM_DEPLOY
if [[ ! "$CONFIRM_DEPLOY" =~ ^[Yy]$ ]]; then
  echo "Aborted before deploy."
  exit 0
fi

(cd "$WORKER_DIR" && "$WRANGLER" deploy)
echo ""
echo "Deploy complete. Verify health with: curl -sS https://<your-worker-url>/health"
