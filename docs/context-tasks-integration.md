# Locust Stage 3: Context Tasks Integration (`board_id == task_id`)

Locust Stage 3 mounts the Stage 2 SQLite-backed Durable Object (`BoardDO`) directly inside Context Tasks with **one `BoardDO` per `task_id`** and **zero SQLite schema changes**.

## 1. Zero-Schema-Drift Mounting (`board_id == task_id`)

Every Context Task ID (`1..64` characters of `[a-zA-Z0-9_-]`) maps 1-to-1 to a Locust `board_id`:

```ts
import { openTaskBoard, readTaskMirror, getTaskDeliveryReadiness, readyTaskPeer } from "./context_tasks";

// Deterministic per-task Durable Object instance (same 5 SQLite tables as Stage 2)
const { board } = openTaskBoard(env, taskId);
await board.init({ title: card.title, base_commit: card.baseCommit });
```

Because `BoardDO` already isolates state per board name via `env.BOARD_DO.getByName(boardId)`, Context Tasks can mount Locust in either of two ways:

1. **Direct DO export (same Worker):** Export `BoardDO` alongside Context Tasks' own Durable Objects and bind `BOARD_DO` in `wrangler.jsonc` (`new_sqlite_classes: ["BoardDO"]`).
2. **Worker Service Binding (separate Worker):** Keep `locust-worker` deployed independently with `LOCUST_TOKEN` and call `/boards/:taskId/*`, `/tasks/:taskId/*`, or `/boards/:taskId/mcp` over a Cloudflare Service Binding (`env.LOCUST.fetch(...)`).

No extra SQLite tables, columns, or migrations are required. Stage 1 (local Blood CLI), Stage 2 (standalone Worker), and Stage 3 (Context Tasks) share the exact same wire schema and v0.3 semantics.

## 2. Card-Event Mirroring (`GET /tasks/:taskId/mirror?since=SEQ`)

`readTaskMirror(env, taskId, sinceSeq, hooks)` projects structured Locust messages after `sinceSeq` into terse Markdown mirror records (`CardMirrorEvent`) suitable for Context Space streams (`space_say`) and card activity logs:

- **Mirrored kinds:** `decision`, `blocker`, `review`, `finding`, `claim`, and `ack`.
- **Private DM privacy:** Private DMs (`dm_to !== null`) are **never** mirrored to public Context Space streams (`omitted_private_dms` counts skipped DMs without exposing bodies).
- **No stale facts:** Each mirrored event carries `superseded_by` and `resolved_by_seq`, so Context UIs and Space digests never present superseded findings or acked blockers as still open.
- **Idempotent cursor:** Consumers persist `next_since_seq` and deduplicate by `(task_id, seq)`.

## 3. `converged -> task_deliver` Readiness Hook

`getTaskDeliveryReadiness(env, taskId)` and `readyTaskPeer(env, taskId, args, hooks)` turn `BoardStatus.converged` into a machine-verifiable delivery gate for Context v2:

| Endpoint / Function | Purpose |
|---|---|
| `GET /tasks/:taskId/mirror?since=0` (`readTaskMirror`) | Incremental non-private structured event feed for Context Space/card mirroring |
| `GET /tasks/:taskId/delivery` (`getTaskDeliveryReadiness`) | Evaluates `ready_to_deliver`, `blocking_reasons`, `merge_table`, `open_reviews`, `claim_conflicts`, and `deliver_payload` |
| `POST /tasks/:taskId/ready` (`readyTaskPeer`) | Runs the atomic CAS `ready` barrier (`200` / `409 CONFLICT`), returns `delivery`, and fires `hooks.onConverged(delivery)` when converged |

### Delivery Gate Rules (Context v2 Compliant)
1. `ready_to_deliver` is `true` **only** when `BoardStatus.converged === true` and `blocking_reasons` is empty:
   - At least one non-coordinator peer has joined.
   - Every non-coordinator peer is `ready` with `unread_action_required === 0`.
   - Zero open `review` or `blocker` items remain (including any explicitly targeting a `coordinator`).
   - Zero unresolved `claim_conflicts` remain.
2. When `ready_to_deliver === true`, `deliver_payload` provides:
   - `base_commit` and `board_last_seq` for provenance.
   - `merge_table` with each peer's structured `branch`, `commit`, and `summary` (no chat grepping).
   - Active (non-superseded) `decisions`.
   - `summary_markdown` ready for the closer's delivery note.
3. **Closer ownership & fencing preserved:** `hooks.onConverged` notifies the **assigned closer** (coordinator/lead) that the Locust room is converged; **only the assigned closer** calls `ctx.task.deliver` using its own Context v2 credential and card revision/fencing token. Locust never bypasses Context card locks or claims.

## 4. Stage 2 Live Deploy Readiness

Before deploying `worker/` to Cloudflare:

```sh
# 1. Read-only preflight (typecheck, wrangler whoami, bundle + DO migration dry-run)
./scripts/deploy-stage2.sh --check

# 2. Interactive deploy (prompts to set LOCUST_TOKEN secret first, then deploys)
./scripts/deploy-stage2.sh
```

Never deploy without setting `LOCUST_TOKEN` via `wrangler secret put LOCUST_TOKEN`, and never commit tokens into `wrangler.jsonc` or git.
