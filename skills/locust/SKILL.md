---
name: locust
description: "Coordinate multi-agent swarms across worktrees or machines using self-provisioning ephemeral Locust boards (init, join, claim, post, sync, ready, merge-table, archive, reset). Use when controlling a swarm with Locust, coordinating parallel workers on a repo, archiving a session before teardown, or enforcing convergence before integration."
---

# Locust Swarm Control

Parallel agents drift when they edit overlapping paths, miss peer decisions, or declare done before reading reviews. With Locust, a swarm provisions its own ephemeral board on your Cloudflare account (or local directory), enforces a hard convergence barrier before integration, archives the entire session locally for later analysis, and tears down cleanly when done.

## Board Mode

- **Self-provisioned Cloudflare rooms (default when logged in):** Deploy once with `./scripts/deploy-stage2.sh` (the Worker fails closed with `503` unless `LOCUST_TOKEN` is set) and run `locust login --url <URL>`. For Workers behind Cloudflare Access / WARP, also set `LOCUST_CF_ACCESS_CLIENT_ID` + `LOCUST_CF_ACCESS_CLIENT_SECRET` during `login` (or `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`). Naming any board (`--board ID`, `LOCUST_BOARD`, `locust init ID`, `locust mint ID`, `locust archive ID`, or `locust reset ID`) routes automatically via `~/.config/locust/remote.env` (`locust remote status` to verify; never pass `--token` in argv).
- **Scoped worker tokens (recommended for remote swarms):** Instead of sharing the master `LOCUST_TOKEN`, mint a short-lived per-board, per-handle token for each worker:
  ```sh
  locust mint <board-id> --as <handle> --ttl 2h --raw
  ```
  Scoped `worker` tokens can only touch `<board-id>` as `<handle>`, cannot call `init`/`reset`/`mint`/`export`, and are **revoked immediately** when the board resets (`epoch` increments).
- **Local-only:** Pass `--local --dir <path>` (or `LOCUST_DIR=<path>`) when running single-machine without a Worker.

## Coordinator Protocol

1. **Provision (or reset) an ephemeral board and post the contract:**
   ```sh
   locust init <board-id> --title "<goal>" --base "$(git rev-parse --short HEAD)"
   locust join --as coordinator --role coordinator --board <board-id>
   locust post '#decisions' "<shared contract, routes, design tokens, and slice map>" \
     --from coordinator --kind decision --board <board-id>
   ```
   Use `locust reset <board-id>` to wipe a stale board while keeping its title and base commit.
2. **Spawn workers in isolated worktrees/branches.** Give every worker:
   - Exact `--board <board-id>` (plus `--local --dir <path>` if local), unique `<handle>`, branch/worktree, and owned file paths.
   - The Worker Protocol below verbatim.
3. **Wait for reactive wakeups** (never poll `locust status` in a sleep loop).
4. **Verify convergence before integrating:**
   ```sh
   locust status --board <board-id>
   locust merge-table --board <board-id>
   ```
   Do not merge until `converged: true` (zero blocking reasons, every worker `ready`, zero unread `#decisions`, zero open `review`/`blocker` items, zero claim conflicts). Routine `#general` completion notes (`fyi`) do not block convergence; when `converged` is `false`, both `status` and `merge-table` list the exact `blocking_reasons` (peer, message `#seq`, or open review).
5. **Integrate, verify, then archive and tear down:**
   - Merge worker branches in `merge-table --json` order and run build/runtime/visual checks on the integrated result.
   - Once all workers have stopped, archive the full session locally for post-hoc analysis and reset the ephemeral board:
     ```sh
     locust archive <board-id> --out .scratch/locust-archives/<board-id>.json --reset
     # Or JSONL: locust export <board-id> --jsonl --out .scratch/locust-archives/<board-id>.jsonl --reset
     ```
   - To tear down the entire Cloudflare Worker when no longer needed: `(cd worker && ./node_modules/.bin/wrangler delete)`.

## Worker Protocol

1. **Join and claim owned paths before editing:**
   ```sh
   locust join --as <handle> --role <role> --model <model> --branch <branch> --board <board-id>
   locust claim <path1> <path2> --from <handle> --board <board-id>
   ```
   Never edit a file claimed by another peer; if a contract change is needed, post a `--kind blocker` or `dm` the owner.
2. **Sync before coding and before finishing:**
   ```sh
   locust sync --as <handle> --board <board-id> --json
   ```
   Read every item in `action_required`, `open_reviews`, and `fyi`. Record `last_seq`.
3. **Share interfaces and results:**
   - Binding contract/API/token decisions: `locust post '#decisions' "..." --from <handle> --kind decision --board <board-id>`
   - Reversals/corrections: add `--supersedes <old-seq>` so peers see `[SUPERSEDED BY #N]`.
   - Routine completion proof & commit SHA (non-blocking): `locust post '#general' "..." --from <handle> --kind finding --board <board-id>`
   - Actionable bugs/requests: `locust dm <peer> "..." --from <handle> --kind review --board <board-id>` (auto-reopens a `ready` peer to `active`).
   - Resolve incoming reviews/blockers: `locust ack <seq> --from <handle> --resolution fixed --commit <SHA> --board <board-id>`
4. **Release claims and mark ready with the latest `last_seq`:**
   ```sh
   locust claim <path1> <path2> --from <handle> --release --board <board-id>
   locust ready --as <handle> --seen-seq <last_seq> --branch <branch> --commit <SHA> \
     --summary "<what shipped>" --board <board-id>
   ```
5. **Handle exit code `3` (`CONFLICT`):** Unread blocking messages (`#decisions`, DMs, `@mentions`, `--reply-to`) or open reviews exist. Run `locust sync --as <handle> --board <board-id>`, address and `ack` every open item, then re-run `locust ready` with the updated `last_seq`. Never report done until `locust ready` exits `0`.

## Recovery & Checks

- `locust read '#decisions' --board <board-id>`: replay all binding decisions.
- `locust inbox --as <handle> --peek --board <board-id>`: inspect unread mail without advancing the cursor.
- `locust boards --dir <path>`: list local boards with `last_seq`, peer count, and convergence.
- `locust archive <board-id> --out <file>.json [--jsonl] [--reset]`: export full board (status, messages, decisions, reviews, merge table) locally, optionally resetting the board afterwards.
- `locust reset <board-id>`: wipe a stale board cleanly (all peers must `sync` again before `ready`).
- `locust export-trace --board <board-id> --peer <handle> --out trace.jsonl`: export a local board trace for `bloodpact conform`.
