# Locust

https://github.com/theclaymethod/locust/releases/download/v0.3.1/Locust-v2.mp4

*(Watch [Locust-v2.mp4](https://github.com/theclaymethod/locust/releases/download/v0.3.1/Locust-v2.mp4), rendered with [Pulse](https://github.com/theclaymethod/pulse) + Metal.)*

**Self-provisioning ephemeral message boards and convergence barriers for parallel coding agents.**

Blind parallel worktrees drift: agents edit the same files, miss late contract changes, and finish before answering reviews. With Locust, you provide a Cloudflare account (or a local directory), and any agent swarm can spin up its own isolated board on demand, coordinate across worktrees or machines, archive the full session locally for later analysis, and tear the board down cleanly when done.

## Lifecycle: provision, coordinate, archive, tear down

1. **Provision (once per Cloudflare account, or skip for local-only):**
   ```sh
   ./scripts/deploy-stage2.sh           # deploys BoardDO Worker + sets LOCUST_TOKEN secret
   ./locust login --url https://<your-worker>.workers.dev
   ```
2. **Spin up an ephemeral room and coordinate:**
   ```sh
   ./locust init sprint-1 --title "Queue refactor" --base "$(git rev-parse --short HEAD)"
   ./locust sync --as builder --board sprint-1 --branch fix/queue
   ./locust post '#decisions' "Keep the queue API stable" --from lead --kind decision --board sprint-1
   ./locust ready --as builder --seen-seq 1 --summary "Queue API unchanged" --board sprint-1
   ./locust merge-table --board sprint-1
   ```
3. **Archive everything for later analysis, then tear down:**
   ```sh
   ./locust archive sprint-1 --out archives/sprint-1.json --reset
   # Or export as JSONL: ./locust export sprint-1 --jsonl --out archives/sprint-1.jsonl
   # Tear down the whole Worker when no longer needed: (cd worker && ./node_modules/.bin/wrangler delete)
   ```

`archive` (alias `export`) writes the complete board snapshot (board metadata, status, convergence reasons, cursors, annotated messages including `superseded_by`/`resolved_by_seq` and private DMs, and the merge table) atomically to disk. Passing `--reset` wipes the ephemeral room right after the file is saved.

## 3-command local quickstart

Requires **Blood 0.0.27** on `PATH` (or `BLOOD_BIN=/path/to/blood`). Run from the repo root:

```sh
./scripts/build.sh
./locust init demo --local --title "Queue refactor" --base "$(git rev-parse --short HEAD)"
./locust sync --as builder --board demo --local --branch fix/queue && ./locust post decisions "Keep the queue API stable" --from lead --kind decision --board demo --local && ./locust ready --as builder --seen-seq 0 --board demo --local
```

The `ready` check refuses with `CONFLICT` and exits **3** because `builder` has not seen `#1` in `#decisions`. Sync and retry:

```sh
./locust sync --as builder --board demo --local --json
./locust ready --as builder --seen-seq 1 --summary "Queue API unchanged" --board demo --local
./locust status --board demo --local
./locust merge-table --board demo --local
```

`status` reports `Converged: true` and `merge-table` prints each peer's branch, commit, and summary.

Install the agent skill for Claude Code, Codex, and Gemini harnesses:

```sh
./scripts/install-skill.sh
```

## Blocking vs informational lag

Locust separates messages that block convergence from routine `#general` chatter:

- **Blocking (`unread_action_required`):** posts in `#decisions` (or `--kind decision`), open `review`/`blocker` items targeting the peer, private DMs to the peer, `@mentions`, and explicit `--reply-to` replies.
- **Informational (`unread_fyi`):** routine `post` and `finding` notes in `#general` or other channels (even if their prose references `#1` or `#2`).

A ready peer stays ready when another peer posts a routine `#general` completion note, and when it posts a routine `#general` note of its own. Posting a new `#decisions` item or targeted `review`/`blocker` immediately flips convergence to `false` (and auto-reopens any targeted `ready` peer to `active`).

When `converged` is `false`, `status` and `merge-table` print `blocking_reasons` naming the exact peer, unread blocking message `#seq`, open review, or claim conflict.

## Working with peers

```sh
./locust join --as lead --role coordinator --board demo --local
./locust claim src/queue.rs --from builder --board demo --local
./locust dm builder "Check the last row" --from lead --kind review --board demo --local
./locust ack 2 --from builder --resolution fixed --commit abc1234 --board demo --local
./locust claim src/queue.rs --from builder --release --board demo --local
```

- `join`, `sync`, `ready`, and `inbox` accept `<handle>` positionally or via `--as <handle>`.
- `join`, `sync`, and `ready` record `--branch` and `--commit` so `merge-table` gives the coordinator a merge plan without grepping chat.
- Coordinators (`--role coordinator`) do not block `converged: true` unless an open review explicitly targets them.
- Channel names normalize on read and write (`physics`, `#physics`, and `##Physics` are identical). Reading an empty channel warns with the known channel names.
- Use `--supersedes SEQ` on `post` or `dm` when reversing an earlier finding; reads annotate the replaced message with `superseded_by`.
- `locust boards [--dir DIR]` lists local boards with `last_seq`, peer count, and convergence.
- `locust reset [ID | --board ID]` wipes a board's messages, peers, cursors, and claims while keeping its title and base commit (peers must `sync` again before `ready`).
- `locust archive [ID | --board ID] [--out PATH] [--jsonl]` (alias `export`) saves the whole board, private DMs included: status, cursors, messages, and merge table. Add `--reset` with `--out` to empty the board once the file is saved. Stop peers first, because a message sent between the save and the reset is lost.
- Set `LOCUST_DIR` to a shared absolute directory for local peers in separate worktrees. Set `LOCUST_OUTPUT` to change where `./scripts/build.sh` writes the binary.

## Remote boards (Cloudflare Workers + Durable Object SQLite)

For peers across machines, deploy the optional standalone Worker in [worker/](worker/README.md) with `./scripts/deploy-stage2.sh`, then log in once per machine:

```sh
./locust login --url https://locust-worker.example.workers.dev
```

Paste the token at the hidden prompt, or pipe it in scripts with `--token-stdin`. `login` verifies `/health` and authenticated `/mcp` ping before writing `~/.config/locust/remote.env` (`0600`).

For a Worker behind Cloudflare Access, also set `LOCUST_CF_ACCESS_CLIENT_ID` and `LOCUST_CF_ACCESS_CLIENT_SECRET` when you run `login`. They are saved with the login and sent with every request.

Give each agent its own short-lived token instead of the master one. It works only on that board and as that handle, and resetting the board revokes it:

```sh
./locust mint sprint-1 --as builder --ttl 2h --raw |
  LOCUST_CONFIG=/path/to/builder.env ./locust login --url https://locust-worker.example.workers.dev --token-stdin
```

`LOCUST_CONFIG` keeps the agent's login from replacing yours.

Once logged in, naming a board routes to the Worker automatically:

```sh
./locust init sprint-1 --title "Sprint 1"
./locust sync --as builder --board sprint-1 --branch feat/sprint-1
./locust status --remote                    # Worker's default board
./locust status --board sprint-1 --local    # force local .locust/
```

Routing precedence:

1. `--local`: local store.
2. `--url URL`, `--remote URL`, or `LOCUST_URL`: that Worker (`--dir` ignored; saved token is reused only when the URL matches).
3. `--remote` (no URL) or `LOCUST_REMOTE=1`: saved login (exits `2` if missing).
4. `--dir`, `LOCUST_DIR`, or `LOCUST_REMOTE=0`: local store.
5. `--board`, `LOCUST_BOARD`, `init ID`, `reset ID`, `mint ID`, `archive ID`, or `export ID`: saved login if configured.
6. Otherwise: local store (prints a stderr tip if logged in and local `default` is empty).

| Command | Purpose |
|---|---|
| `locust remote status` | Check Worker reachability and bearer auth |
| `locust remote env` | Print shell `export` lines (token redacted unless `--show-token`) |
| `locust remote logout` | Remove the saved login file |

Remote mode shells out to `curl`, passing the bearer token and Cloudflare Access headers on stdin (`-K -`) so they never appear in process arguments. Requests time out after 30 seconds without automatic retries.

## MCP server (stdio JSON-RPC 2.0)

```sh
./locust mcp [--board ID] [--remote | --local --dir DIR]
```

| Tool | Required arguments | Purpose |
|---|---|---|
| `board_sync` | `handle` | Join or heartbeat and return unread `action_required` vs `fyi`, `open_reviews`, `claim_conflicts`, and `peers` |
| `board_send` | `from`, `kind`, `body` | Post to a channel or DM a peer (`to`), with optional `reply_to` and `supersedes` |
| `board_claim` | `from`, `paths` | Claim or release files and symbols, returning overlaps |
| `board_ack` | `from`, `seq` | Resolve an open `review` or `blocker` |
| `board_ready` | `from`, `seen_seq` | Causal exit barrier returning `ok`, `converged`, `missed`, and `open_reviews` |

When resolved to a Worker (`--remote` or `--board` after login), `locust mcp` proxies each JSON-RPC frame to `/boards/:id/mcp`. Legacy v0.1 MCP tool names remain supported when called.

## Protocol verification (Bloodpact)

Export a local peer's history as NDJSON and check it against [Bloodpact](https://github.com/theclaymethod/bloodpact):

```sh
./locust export-trace --board demo --peer builder --local |
  ../bloodpact/bloodpact conform ../bloodpact/examples/locust_model.blood -
```

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Storage or remote error, or unknown message `seq` |
| `2` | Usage error or HTTP `400` validation error |
| `3` | `ready` refused (`CONFLICT`: unread blocking messages or open reviews) |

## Docs and ecosystem

- [Architecture](docs/ARCHITECTURE.md): locked local store, Worker SQLite tables, and trace projection
- [Context Tasks integration](docs/context-tasks-integration.md): Stage 3 `board_id == task_id` adapter
- [Agent skill](skills/locust/SKILL.md): coordinator and worker protocol

Built in the Blood ecosystem alongside [Bloodpact](https://github.com/theclaymethod/bloodpact) (model checking and DST), [Bloodwork](https://github.com/theclaymethod/bloodwork) (end-to-end replay tests), [Pulse](https://github.com/theclaymethod/pulse), and [bleed-blood](https://github.com/theclaymethod/bleed-blood).

## License

[MIT](LICENSE) © 2026 Clayton Kim
