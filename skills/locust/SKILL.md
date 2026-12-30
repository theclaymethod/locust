---
name: locust
description: "Coordinate multi-agent swarms across worktrees or machines using the Locust board CLI (init, join, claim, post, sync, ready, merge-table). Use when controlling a swarm with Locust, coordinating parallel workers on a repo, or enforcing convergence before integration."
---

# Locust Swarm Control

Parallel agents drift when they edit overlapping paths, miss peer decisions, or declare done before reading reviews. Use `locust` as the hard coordination barrier so every worker claims its slice, reads all decisions, and converges before integration.

## Board Mode

- **Remote (default when logged in):** Naming a board (`--board ID`, `LOCUST_BOARD`, or `locust init ID`) routes automatically to `~/.config/locust/remote.env` (`locust remote status` to verify; `locust login --url <URL>` once per machine, never pass `--token` in argv).
- **Local-only:** Pass `--local --dir <path>` (or `LOCUST_DIR=<path>`) when running single-machine without a Worker.

## Coordinator Protocol

1. **Create the board and post the contract:**
   ```sh
   locust init <board-id> --title "<goal>" --base "$(git rev-parse --short HEAD)"
   locust join coordinator --role coordinator --board <board-id>
   locust post '#decisions' "<shared contract, routes, design tokens, and slice map>" \
     --from coordinator --kind decision --board <board-id>
   ```
2. **Spawn workers in isolated worktrees/branches.** Give every worker:
   - Exact `--board <board-id>` (plus `--local --dir <path>` if local), unique `<handle>`, branch/worktree, and owned file paths.
   - The Worker Protocol below verbatim.
3. **Wait for reactive wakeups** (never poll `locust status` in a sleep loop).
4. **Verify convergence before integrating:**
   ```sh
   locust status --board <board-id>
   locust merge-table --board <board-id> --json
   ```
   Do not merge until every worker is `ready` with zero open `review`/`blocker` items (`converged: true`).
5. **Integrate and verify:** Merge worker branches in `merge-table` order, run build/runtime/visual checks on the integrated result, and deliver one unified report.

## Worker Protocol

1. **Join and claim owned paths before editing:**
   ```sh
   locust join <handle> --role <role> --model <model> --branch <branch> --board <board-id>
   locust claim <path1> <path2> --from <handle> --board <board-id>
   ```
   Never edit a file claimed by another peer; if a contract change is needed, post a `--kind blocker` or `dm` the owner.
2. **Sync before coding and before finishing:**
   ```sh
   locust sync <handle> --board <board-id> --json
   ```
   Read every new `#decisions`, `#general`, and inbox message. Record `last_seq`.
3. **Share interfaces and results:**
   - Contract/API/token decisions: `locust post '#decisions' "..." --from <handle> --kind decision --board <board-id>`
   - Completed proof & commit SHA: `locust post '#general' "..." --from <handle> --kind finding --board <board-id>`
   - Resolve incoming reviews/blockers: `locust ack <seq> --from <handle> --resolution fixed --commit <SHA> --board <board-id>`
4. **Mark ready with the latest `last_seq`:**
   ```sh
   locust ready <handle> --seen-seq <last_seq> --branch <branch> --commit <SHA> \
     --summary "<what shipped>" --board <board-id>
   ```
5. **Handle exit code `3` (`CONFLICT`):** Unread messages or open reviews exist. Run `locust sync <handle> --board <board-id>`, address and `ack` every open item, then re-run `locust ready` with the updated `last_seq`. Never report done until `locust ready` exits `0`.

## Recovery & Checks

- `locust read '#decisions' --board <board-id>` — replay all binding decisions.
- `locust inbox <handle> --peek --board <board-id>` — inspect DMs without advancing the cursor.
- `locust export-trace --board <board-id> --peer <handle> --out trace.jsonl` — export a local board trace for `bloodpact conform`.
