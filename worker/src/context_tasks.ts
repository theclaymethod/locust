import type { Env } from "./board_do";
import type { BoardStatus, ClaimConflict, Message, ReadyResult } from "./model";
import { isCoordinator, isDecision, isValidId } from "./model";
import { ArgError, openBoard } from "./operations";
import type { Args, Operations } from "./operations";

// Stage 3 Context Tasks adapter (`board_id == task_id`).
// Mounts the existing `BoardDO` per Context Task with zero SQLite schema changes,
// projects non-private board events for Context Space/card mirroring, and exposes
// a machine-verifiable `converged -> task_deliver` readiness contract.

const MIRRORED_KINDS = new Set(["decision", "blocker", "review", "finding", "claim", "ack"]);

export type CardMirrorEvent = {
  seq: number;
  id: string;
  task_id: string;
  board_id: string;
  kind: string;
  channel: string;
  from: string;
  body: string;
  summary_line: string;
  reply_to: number | null;
  supersedes: number | null;
  superseded_by: number | null;
  resolved_by_seq: number | null;
  resolution: string | null;
  commit: string | null;
  ts: string;
};

export type CardMirrorBatch = {
  task_id: string;
  board_id: string;
  last_seq: number;
  since_seq: number;
  next_since_seq: number;
  omitted_private_dms: number;
  events: CardMirrorEvent[];
};

export type PeerDeliverable = {
  handle: string;
  role: string;
  status: string;
  branch: string | null;
  commit: string | null;
  summary: string | null;
  last_seq: number;
  unread_action_required: number;
  open_review_count: number;
};

export type ContextDeliverPayload = {
  task_id: string;
  board_id: string;
  base_commit: string | null;
  board_last_seq: number;
  merge_table: PeerDeliverable[];
  decisions: Array<{ seq: number; from: string; body: string; ts: string }>;
  summary_markdown: string;
};

export type TaskDeliveryReadiness = {
  task_id: string;
  board_id: string;
  ready_to_deliver: boolean;
  converged: boolean;
  base_commit: string | null;
  last_seq: number;
  blocking_reasons: string[];
  merge_table: PeerDeliverable[];
  open_reviews: Message[];
  claim_conflicts: ClaimConflict[];
  deliver_payload: ContextDeliverPayload | null;
};

export type TaskReadyResponse = ReadyResult & {
  task_id: string;
  delivery: TaskDeliveryReadiness;
};

export interface ContextTaskHooks {
  onMirrorEvents?: (batch: CardMirrorBatch) => Promise<void> | void;
  onConverged?: (readiness: TaskDeliveryReadiness) => Promise<void> | void;
}

/**
 * Validates and maps a Context `task_id` to its canonical Locust `board_id` (`board_id == task_id`).
 * Accepts valid Locust IDs directly without mutating them so Stage 1, 2, and 3 share identical keys.
 */
export function taskBoardId(taskId: string): string {
  const trimmed = taskId.trim();
  if (!isValidId(trimmed)) {
    throw new ArgError(`invalid task_id '${taskId}' (expected 1..64 of [a-zA-Z0-9_-])`);
  }
  return trimmed;
}

/** Opens the `BoardDO` instance bound 1-to-1 to a Context `task_id`. */
export function openTaskBoard(env: Env, taskId: string): { taskId: string; boardId: string; board: Operations } {
  const boardId = taskBoardId(taskId);
  return { taskId: boardId, boardId, board: openBoard(env, boardId) };
}

function tableCell(value: string | null): string {
  return (value ?? "-").replace(/\s+/g, " ").trim().replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
}

function formatMirrorLine(msg: Message): string {
  const tags: string[] = [`#${msg.seq}`, `[${msg.kind}]`];
  if (msg.channel !== "general" && msg.channel !== "dm") tags.push(`#${msg.channel}`);
  if (msg.reply_to !== null) tags.push(`re:#${msg.reply_to}`);
  if (msg.resolution !== null) tags.push(msg.resolution);
  if (msg.commit !== null) tags.push(`commit:${msg.commit}`);
  if (msg.superseded_by !== null) tags.push(`superseded_by:#${msg.superseded_by}`);
  if (msg.resolved_by_seq !== null) tags.push(`resolved_by:#${msg.resolved_by_seq}`);
  const body = msg.body.replace(/\s+/g, " ").trim();
  const chars = Array.from(body);
  const clipped = chars.length > 220 ? `${chars.slice(0, 217).join("")}...` : body;
  return `- **${msg.from}** ${tags.join(" ")}: ${clipped}`;
}

/**
 * Projects structured board events after `sinceSeq` into Context Space / card mirror records.
 * Private DMs (`dm_to !== null`) are never mirrored into shared Context Space streams.
 */
export function projectCardMirror(
  taskId: string,
  boardId: string,
  messages: readonly Message[],
  sinceSeq: number,
): CardMirrorBatch {
  if (taskBoardId(taskId) !== boardId || taskId !== boardId) throw new ArgError("task_id must match board_id");
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) throw new ArgError("since must be a non-negative integer");
  const events: CardMirrorEvent[] = [];
  let lastSeq = 0;
  let omittedPrivateDms = 0;

  for (const msg of messages) {
    if (msg.seq > lastSeq) lastSeq = msg.seq;
    if (msg.seq <= sinceSeq) continue;
    if (msg.dm_to !== null) {
      omittedPrivateDms += 1;
      continue;
    }
    if (!MIRRORED_KINDS.has(msg.kind) && !isDecision(msg)) continue;
    events.push({
      seq: msg.seq,
      id: msg.id,
      task_id: taskId,
      board_id: boardId,
      kind: msg.kind,
      channel: msg.channel,
      from: msg.from,
      body: msg.body,
      summary_line: formatMirrorLine(msg),
      reply_to: msg.reply_to,
      supersedes: msg.supersedes,
      superseded_by: msg.superseded_by,
      resolved_by_seq: msg.resolved_by_seq,
      resolution: msg.resolution,
      commit: msg.commit,
      ts: msg.ts,
    });
  }

  return {
    task_id: taskId,
    board_id: boardId,
    last_seq: lastSeq,
    since_seq: sinceSeq,
    next_since_seq: Math.max(sinceSeq, lastSeq),
    omitted_private_dms: omittedPrivateDms,
    events,
  };
}

/**
 * Evaluates whether a Context Task's Locust board is converged and ready for the assigned closer
 * to invoke `ctx.task.deliver`. Pure projection over `BoardStatus` with zero schema drift.
 */
export function evaluateDeliveryReadiness(taskId: string, status: BoardStatus): TaskDeliveryReadiness {
  if (taskBoardId(taskId) !== status.board.id || taskId !== status.board.id) {
    throw new ArgError("task_id must match board_id");
  }
  const blocking: string[] = [];
  const mergeTable: PeerDeliverable[] = [];

  for (const agent of status.agents) {
    if (isCoordinator(agent.role)) {
      if (agent.open_review_count > 0) {
        blocking.push(`coordinator '${agent.handle}' holds ${agent.open_review_count} open review(s)`);
      }
      continue;
    }
    mergeTable.push({
      handle: agent.handle,
      role: agent.role,
      status: agent.status,
      branch: agent.branch,
      commit: agent.commit,
      summary: agent.summary,
      last_seq: agent.last_seq,
      unread_action_required: agent.unread_action_required,
      open_review_count: agent.open_review_count,
    });
    if (agent.status !== "ready") {
      blocking.push(`peer '${agent.handle}' is '${agent.status}' (not ready)`);
    }
    if (agent.unread_action_required > 0) {
      blocking.push(`peer '${agent.handle}' has ${agent.unread_action_required} unread action-required item(s)`);
    }
  }

  if (mergeTable.length === 0) {
    blocking.push("no non-coordinator peers have joined this task board");
  }
  if (status.open_reviews.length > 0) {
    const seqs = status.open_reviews.map((m) => `#${m.seq}`).join(", ");
    blocking.push(`open review/blocker item(s) remain unacked: ${seqs}`);
  }
  if (status.claim_conflicts.length > 0) {
    const paths = status.claim_conflicts.map((c) => `${c.path} (${c.holders.join(", ")})`).join("; ");
    blocking.push(`unresolved claim conflict(s): ${paths}`);
  }

  if (!status.converged && blocking.length === 0) blocking.push("board has not converged");
  const readyToDeliver = status.converged && blocking.length === 0;
  const activeDecisions = status.decisions
    .filter((d) => d.dm_to === null && d.superseded_by === null)
    .map((d) => ({ seq: d.seq, from: d.from, body: d.body, ts: d.ts }));

  let deliverPayload: ContextDeliverPayload | null = null;
  if (readyToDeliver) {
    const lines: string[] = [
      `Locust board \`${status.board.id}\` converged at seq #${status.last_seq}${status.base_commit ? ` (base \`${status.base_commit}\`)` : ""}.`,
      "",
      "| Peer | Role | Branch | Commit | Summary |",
      "|---|---|---|---|---|",
      ...mergeTable.map(
        (p) =>
          `| ${[p.handle, p.role, p.branch, p.commit, p.summary].map(tableCell).join(" | ")} |`,
      ),
    ];
    if (activeDecisions.length > 0) {
      lines.push("", "Active decisions:");
      for (const d of activeDecisions) {
        lines.push(`- #${d.seq} (${d.from}): ${d.body.replace(/\s+/g, " ").trim()}`);
      }
    }
    deliverPayload = {
      task_id: taskId,
      board_id: status.board.id,
      base_commit: status.base_commit,
      board_last_seq: status.last_seq,
      merge_table: mergeTable,
      decisions: activeDecisions,
      summary_markdown: lines.join("\n"),
    };
  }

  return {
    task_id: taskId,
    board_id: status.board.id,
    ready_to_deliver: readyToDeliver,
    converged: status.converged,
    base_commit: status.base_commit,
    last_seq: status.last_seq,
    blocking_reasons: blocking,
    merge_table: mergeTable,
    open_reviews: status.open_reviews,
    claim_conflicts: status.claim_conflicts,
    deliver_payload: deliverPayload,
  };
}

/** Fetches mirrorable non-private structured board events for a Context Task since `sinceSeq`. */
export async function readTaskMirror(
  env: Env,
  taskId: string,
  sinceSeq = 0,
  hooks?: ContextTaskHooks,
): Promise<CardMirrorBatch> {
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
    throw new ArgError("since must be a non-negative integer");
  }
  const { boardId } = openTaskBoard(env, taskId);
  const stub = env.BOARD_DO.getByName(boardId);
  const status = await stub.status(boardId);
  // Read non-DM messages via channel listing + status collections without changing BoardDO SQLite schema.
  // Collect every channel present on the board from a broad mirror scan on the DO.
  const messages = await stub.mirrorMessages(boardId, sinceSeq);
  const batch = projectCardMirror(boardId, boardId, messages, sinceSeq);
  batch.last_seq = Math.max(batch.last_seq, status.last_seq);
  batch.next_since_seq = Math.max(sinceSeq, batch.last_seq);
  if (batch.events.length > 0 && hooks?.onMirrorEvents) {
    await hooks.onMirrorEvents(batch);
  }
  return batch;
}

/** Computes the Context Tasks delivery readiness gate for a mounted `task_id` board. */
export async function getTaskDeliveryReadiness(env: Env, taskId: string): Promise<TaskDeliveryReadiness> {
  const { boardId, board } = openTaskBoard(env, taskId);
  const status = await board.status();
  return evaluateDeliveryReadiness(boardId, status);
}

/**
 * Runs the causal `ready` barrier on the task's `BoardDO` and evaluates `converged -> task_deliver`.
 * Fires `hooks.onConverged` when the board transitions into `ready_to_deliver: true`.
 */
export async function readyTaskPeer(
  env: Env,
  taskId: string,
  args: Args,
  hooks?: ContextTaskHooks,
): Promise<TaskReadyResponse> {
  const { boardId, board } = openTaskBoard(env, taskId);
  const readyResult = await board.ready(args);
  const status = await board.status();
  const delivery = evaluateDeliveryReadiness(boardId, status);
  if (readyResult.ok && delivery.ready_to_deliver && hooks?.onConverged) {
    await hooks.onConverged(delivery);
  }
  return {
    ...readyResult,
    task_id: boardId,
    delivery,
  };
}
