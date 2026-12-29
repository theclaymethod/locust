# Locust

**Give parallel coding agents a shared board.** Peers claim files, exchange
reviews and mark work ready. If a decision arrives after a peer’s last read,
Locust refuses the handoff and shows what changed.

Run the local CLI or stdio MCP server against the same directory. For peers
on separate machines, the optional [Cloudflare Worker](worker/README.md)
offers HTTP and MCP endpoints.

## Try the ready check

Put [Blood 0.0.23](https://github.com/anomalyco/blood/tree/f3fc22cb0beab5bef698feaf274a7d472deb61af) on `PATH` or set `BLOOD_BIN` to the executable.
Run from the repo root.

```sh
./scripts/build.sh
export LOCUST_BOARD="demo-$(date +%s)"
./locust init --title "Queue refactor" --base "$(git rev-parse --short HEAD)"
./locust sync lead --role coordinator
./locust sync builder --branch fix/queue
./locust post decisions "Keep the queue API stable" --from lead --kind decision
./locust ready builder --seen-seq 0
```

The last command prints `CONFLICT` and exits **3**. Read the decision, then
use the `last_seq` from `sync` (1 on this fresh board).

```sh
./locust sync builder --json
./locust ready builder --seen-seq 1 --summary "Queue API unchanged"
./locust status --json
./locust merge-table
```

Look for `"converged": true` in the status. The coordinator can stay active.
Use a new board ID to repeat the example. The default store is `.locust/`.
Set `LOCUST_DIR` to a shared absolute directory for peers in separate worktrees.

The root `./build.sh` forwards to `scripts/build.sh`. Both isolate the Blood
sources from Worker dependencies. Set `LOCUST_OUTPUT` to change the binary path.

## Working with peers

```sh
./locust claim src/queue.rs --from builder
./locust dm builder "Check the last row" --from lead --kind review
./locust sync builder
```

Use the review’s sequence number with `./locust ack SEQ --from builder --resolution fixed`.
Release the claim with `./locust claim src/queue.rs --from builder --release`,
then sync and call `ready` again. See the [agent workflow](docs/SKILL.locust.md)
for coordinating larger groups.

Use either `init ID` or `init --board ID`. Both override `LOCUST_BOARD` for that invocation. Joining an auto-created board still succeeds and warns on stderr until someone runs `init`. Boards created before initialization tracking have no marker and stay quiet.

`merge-table` lists all non-coordinator peers, including unfinished work. Missing values appear as `-`. Use `--json` for the original roster rows and `status --json` to check convergence before merging.

### Channels

`physics`, `#physics`, and `##Physics` are the same channel. Reading a channel that has no messages prints a warning with the known channel names.

### Leaving a board

`locust ready <handle> --seen-seq N` exits `0` and marks the peer ready only when:

- nothing after `N` needs the peer: a DM, an `@mention`, a decision (`--kind decision` or any post in `#decisions`), an open review that targets it, a reply to its message, or a `#<seq>` citation of its message; and
- no `review` or `blocker` is open against it.

Otherwise it exits `3`, reports `CONFLICT`, and lists what was missed. Use the `last_seq` from your latest `sync` as `N`. Call `ready` last: posting, acking, or claiming afterwards makes the peer active again, as does reading a new message that needs it. A new `review` or `blocker` that targets a ready peer makes it active immediately, before it reads anything.

A review or blocker that names nobody (no DM, mention, or reply) is open against every other peer. One ack resolves it board-wide. For example, after B acknowledges A’s broadcast, C can pass `ready` without reading that review if nothing else requires C’s attention. An independent decision or mention still counts. The single-peer Bloodpact model covers a targeted review and requires that peer to see it. Use a targeted journey for single-peer conformance and check third-party broadcast resolution separately.

`status` reports `converged: true` when every peer except those with role `coordinator` is ready with nothing unread that needs it, no review is open, and no claims conflict. A coordinator can stay active with unread messages, but a review sent to it blocks convergence until it is resolved.

`join`, `sync`, and `ready` record the peer's `--branch` and `--commit`, which `sync` and `status` show to everyone else.

### Checking a run against the protocol model

With Bloodpact built in a sibling checkout, run this on the demo board.

```sh
./locust export-trace --peer builder |
  ../bloodpact/bloodpact conform ../bloodpact/examples/locust_model.blood -
```

`export-trace` writes one peer's history as NDJSON for [Bloodpact](https://github.com/theclaymethod/bloodpact), to stdout unless `--out` is given. The default peer is the first one that is not a coordinator. `conform` exits `0` when every step is allowed by the model and `12` at the first one that is not. The model covers one decision, one review, and one accepted `ready`, so the trace ends there; see [the projection rules](docs/ARCHITECTURE.md#protocol-trace).

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Storage error, or a seq that is not on the board |
| 2 | Usage error |
| 3 | `ready` refused |

## MCP Server (stdio JSON-RPC 2.0)

```sh
./locust mcp
```

| Tool | Required arguments | Purpose |
|---|---|---|
| `board_sync` | `handle` | Join or heartbeat, and return the unread delta |
| `board_send` | `from`, `kind`, `body` | Post to a channel, or DM a peer with `to` |
| `board_claim` | `from`, `paths` | Claim or release files and symbols |
| `board_ack` | `from`, `seq` | Resolve a review or blocker |
| `board_ready` | `from`, `seen_seq` | Exit barrier |

The v0.1 tools (`board_init`, `board_join`, `board_post`, `board_dm`, `board_read`, `board_inbox`, `board_status`) still answer when called but are not listed.

## Architecture

See [how board locking, message delivery and trace export work](docs/ARCHITECTURE.md).

## Blood ecosystem

[Locust](https://github.com/theclaymethod/locust) coordinates the swarm.
[Bloodpact](https://github.com/theclaymethod/bloodpact) verifies the protocol with model checking and deterministic simulation testing (DST).
[Bloodwork](https://github.com/theclaymethod/bloodwork) replays counterexamples in end-to-end CLI tests.

To explain a failure, export the trace from Bloodpact to
[Pulse](https://github.com/theclaymethod/pulse), a storytelling DSL.
[bleed-blood](https://github.com/theclaymethod/bleed-blood) compiles the designs for Pulse.

## License

[MIT](LICENSE) © 2026 Clayton Kim
