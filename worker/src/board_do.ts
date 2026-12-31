import { DurableObject } from "cloudflare:workers";
import {
  annotateMessages,
  buildArchive,
  buildStatus,
  emptyChannelWarning,
  findClaimConflicts,
  isActionRequiredFor,
  isReviewKind,
  isRoutineNote,
  isVisibleToInbox,
  matchesChannel,
  mergeMentions,
  normalizeChannel,
  normalizeClaimPath,
  openReviewsFor,
  reviewTargets,
} from "./model";
import type {
  AckResult,
  Agent,
  Board,
  BoardArchive,
  BoardStatus,
  Claim,
  ClaimAction,
  ClaimResult,
  Cursors,
  Draft,
  InboxResult,
  Log,
  Message,
  ReadResult,
  ReadyResult,
  SyncResult,
} from "./model";

export interface Env {
  BOARD_DO: DurableObjectNamespace<BoardDO>;
  LOCUST_TOKEN?: string;
  /** Local dev only: `1` or `true` allows unauthenticated requests while `LOCUST_TOKEN` is unset. */
  LOCUST_DEV_ALLOW_UNAUTH?: string;
}

/** A `supersedes`, `reply_to`, or ack target that is not on the board. */
export type UnknownSeq = { unknown_seq: number };

/** Omitted fields keep the agent's current value. */
type AgentPatch = {
  model?: string;
  role?: string;
  status?: "active" | "ready";
  commit?: string;
  summary?: string;
  branch?: string;
};

export type JoinInput = { handle: string; model?: string; role?: string; branch?: string; commit?: string };
export type SyncInput = JoinInput & { peek?: boolean; include_superseded?: boolean };
export type ClaimInput = { from: string; paths: string[]; action?: ClaimAction; note?: string };
export type AckInput = { from: string; seq: number; resolution?: string; commit?: string; note?: string };
export type ReadyInput = { from: string; seen_seq: number; commit?: string; branch?: string; summary?: string };
export type ReadInput = { channel: string; since?: number; thread_id?: string };

type MessageRow = {
  seq: number;
  id: string;
  board_id: string;
  channel: string;
  dm_to: string | null;
  thread_id: string | null;
  from_agent: string;
  kind: string;
  body: string;
  mentions_json: string;
  reply_to: number | null;
  supersedes: number | null;
  resolution: string | null;
  commit_sha: string | null;
  ts: string;
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    base_commit TEXT,
    created_at TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS agents (
    handle TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    role TEXT NOT NULL,
    status TEXT NOT NULL,
    commit_sha TEXT,
    branch TEXT,
    summary TEXT,
    last_seen TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    board_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    dm_to TEXT,
    thread_id TEXT,
    from_agent TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    reply_to INTEGER,
    supersedes INTEGER,
    resolution TEXT,
    commit_sha TEXT,
    ts TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel, seq);
  CREATE INDEX IF NOT EXISTS idx_messages_dm_seq ON messages(dm_to, seq);
  CREATE INDEX IF NOT EXISTS idx_messages_kind_seq ON messages(kind, seq);
  CREATE TABLE IF NOT EXISTS cursors (
    agent TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS claims (
    path TEXT NOT NULL,
    handle TEXT NOT NULL,
    note TEXT,
    ts TEXT NOT NULL,
    PRIMARY KEY (path, handle)
  );
`;

const now = (): string => new Date().toISOString();

/**
 * One board. Each RPC method is a single synchronous `transactionSync`, which plays the role of
 * the CLI's board lock: nothing can land between a check and its write, and a throw rolls back.
 * Arguments are expected to have been validated by `operations.ts`.
 */
export class BoardDO extends DurableObject<Env> {
  readonly #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      this.#sql.exec(SCHEMA);
      this.#addMissingEpochColumn();
    });
  }

  /** The epoch that scoped tokens must carry. Reading it never creates the board. */
  epoch(boardId: string): number {
    const [row] = this.#sql.exec<{ epoch: number }>("SELECT epoch FROM boards WHERE id = ?", boardId).toArray();
    return row?.epoch ?? 1;
  }

  /** Creates the board if missing, so that a later reset has an epoch to advance. */
  ensureEpoch(boardId: string): number {
    return this.#atomically(() => {
      this.#ensureBoard(boardId);
      return this.epoch(boardId);
    });
  }

  init(boardId: string, options: { title?: string; base_commit?: string } = {}): Board {
    return this.#atomically(() => this.#ensureBoard(boardId, options.title, options.base_commit));
  }

  /**
   * Empties the board, restarts its `seq` at 1 and revokes every scoped token minted for it. The
   * title and base commit stay unless given.
   */
  reset(boardId: string, options: { title?: string; base_commit?: string } = {}): Board {
    return this.#atomically(() => {
      for (const table of ["messages", "agents", "cursors", "claims"]) this.#sql.exec(`DELETE FROM ${table}`);
      this.#ensureBoard(boardId);
      this.#sql.exec("UPDATE boards SET created_at = ?, epoch = epoch + 1 WHERE id = ?", now(), boardId);
      return this.#ensureBoard(boardId, options.title, options.base_commit);
    });
  }

  join(boardId: string, input: JoinInput): Agent {
    return this.#atomically(() => {
      this.#ensureBoard(boardId);
      return this.#registerAgent(input.handle, {
        model: input.model ?? "unknown",
        role: input.role ?? "peer",
        branch: input.branch,
        commit: input.commit,
        status: "active",
      });
    });
  }

  /** Joins or heartbeats `handle` and returns everything it has not read, in one call. */
  sync(boardId: string, input: SyncInput): SyncResult {
    const { handle, model, role, branch, commit, peek = false, include_superseded = false } = input;
    return this.#atomically(() => {
      const board = this.#ensureBoard(boardId);
      const log = this.#log();
      const cursorBefore = this.#cursors().get(handle) ?? 0;
      const unread = log.messages.filter((msg) => isVisibleToInbox(msg, handle, cursorBefore));
      const actionRequired = unread.filter((msg) => isActionRequiredFor(msg, handle, log));
      const others = unread.filter((msg) => !isActionRequiredFor(msg, handle, log));
      const fyi = include_superseded ? others : others.filter((msg) => msg.superseded_by === null);

      const cursorAfter = peek ? cursorBefore : this.#advanceCursor(handle, log.lastSeq);
      this.#registerAgent(handle, {
        model,
        role,
        branch,
        commit,
        status: actionRequired.length > 0 ? "active" : undefined,
      });
      const cursors = this.#cursors();
      return {
        board_id: boardId,
        handle,
        base_commit: board.base_commit,
        cursor_before: cursorBefore,
        cursor_after: cursorAfter,
        last_seq: log.lastSeq,
        peek,
        action_required: actionRequired,
        fyi,
        superseded_omitted: others.length - fyi.length,
        open_reviews: openReviewsFor(log, handle),
        claim_conflicts: findClaimConflicts(this.#claims()).filter(({ holders }) => holders.includes(handle)),
        peers: this.#agents().map((agent) => ({
          handle: agent.handle,
          role: agent.role,
          status: agent.status,
          last_seq: cursors.get(agent.handle) ?? 0,
          branch: agent.branch,
          commit: agent.commit,
        })),
      };
    });
  }

  send(boardId: string, draft: Draft): Message | UnknownSeq {
    return this.#atomically(() => {
      for (const target of [draft.reply_to, draft.supersedes]) {
        if (target !== undefined && this.#channelOf(target) === undefined) return { unknown_seq: target };
      }
      return this.#append(boardId, draft);
    });
  }

  /** Claims are advisory: overlaps are reported, not refused. */
  claim(boardId: string, input: ClaimInput): ClaimResult {
    const { from: handle, action = "claim", note } = input;
    return this.#atomically(() => {
      this.#ensureBoard(boardId);
      const paths = [...new Set(input.paths.map(normalizeClaimPath))];
      const ts = now();
      for (const path of paths) {
        this.#sql.exec("DELETE FROM claims WHERE path = ? AND handle = ?", path, handle);
        if (action === "claim") {
          this.#sql.exec(
            "INSERT INTO claims (path, handle, note, ts) VALUES (?, ?, ?, ?)",
            path,
            handle,
            note ?? null,
            ts,
          );
        }
      }
      this.#touchAgent(handle, { status: "active" });
      const claims = this.#claims();
      return { board_id: boardId, handle, action, paths, claims, claim_conflicts: findClaimConflicts(claims) };
    });
  }

  ack(boardId: string, input: AckInput): AckResult | UnknownSeq {
    const { from, seq, resolution = "accepted", commit, note } = input;
    return this.#atomically(() => {
      const channel = this.#channelOf(seq);
      if (channel === undefined) return { unknown_seq: seq };
      const ack = this.#append(boardId, {
        channel,
        from,
        kind: "ack",
        body: note ?? "",
        reply_to: seq,
        resolution,
        commit,
      });
      return {
        seq,
        ack_seq: ack.seq,
        from,
        resolution,
        commit: commit ?? null,
        note: note ?? null,
        open_reviews_remaining: openReviewsFor(this.#log(), from).length,
      };
    });
  }

  /**
   * Marks `from` ready only if nothing after `seen_seq` needs it and no review is open against it.
   */
  ready(boardId: string, input: ReadyInput): ReadyResult {
    const { from: handle, seen_seq, commit, branch, summary } = input;
    return this.#atomically(() => {
      this.#ensureBoard(boardId);
      const log = this.#log();
      // A seen_seq past the end of the board, such as one from before a reset, proves nothing was
      // read, so only the peer's own cursor counts.
      const seen = seen_seq > log.lastSeq ? (this.#cursors().get(handle) ?? 0) : seen_seq;
      const unseen = log.messages.filter((msg) => msg.seq > seen);
      const missed = unseen.filter((msg) => isActionRequiredFor(msg, handle, log));
      const fyi = unseen.filter(
        (msg) =>
          msg.kind !== "ack" && isVisibleToInbox(msg, handle, seen) && !isActionRequiredFor(msg, handle, log),
      );
      const openReviews = openReviewsFor(log, handle);
      const ok = missed.length === 0 && openReviews.length === 0;
      if (ok) {
        this.#registerAgent(handle, { status: "ready", commit, branch, summary });
        this.#advanceCursor(handle, seen);
      } else {
        this.#touchAgent(handle, { status: "active" });
      }
      return {
        ok,
        reason: ok ? null : "CONFLICT",
        handle,
        seen_seq,
        last_seq: log.lastSeq,
        branch: branch ?? null,
        commit: commit ?? null,
        summary: summary ?? null,
        converged: ok && this.#status(boardId).converged,
        missed,
        open_reviews: openReviews,
        fyi,
      };
    });
  }

  read(boardId: string, input: ReadInput): ReadResult {
    const { since = 0, thread_id } = input;
    const channel = normalizeChannel(input.channel);
    const log = this.#log();
    return {
      board_id: boardId,
      channel,
      since,
      thread_id: thread_id ?? null,
      warning: emptyChannelWarning(log, channel),
      messages: log.messages.filter((msg) => matchesChannel(msg, channel, since, thread_id)),
    };
  }

  inbox(boardId: string, input: { handle: string; peek?: boolean }): InboxResult {
    const { handle, peek = false } = input;
    return this.#atomically(() => {
      const log = this.#log();
      const cursorBefore = this.#cursors().get(handle) ?? 0;
      const messages = log.messages.filter((msg) => isVisibleToInbox(msg, handle, cursorBefore));
      const surfacedAction = messages.some((msg) => isActionRequiredFor(msg, handle, log));
      const cursorAfter = peek ? cursorBefore : this.#advanceCursor(handle, log.lastSeq);
      this.#touchAgent(handle, { status: surfacedAction ? "active" : undefined });
      return {
        board_id: boardId,
        agent: handle,
        cursor_before: cursorBefore,
        cursor_after: cursorAfter,
        peek,
        messages,
      };
    });
  }

  status(boardId: string): BoardStatus {
    return this.#atomically(() => this.#status(boardId));
  }

  /** Snapshots the whole board in one transaction, so its messages, cursors and status agree. */
  export(boardId: string): BoardArchive {
    return this.#atomically(() => buildArchive(now(), this.#status(boardId), this.#cursors(), this.#log()));
  }

  /** Returns annotated messages after `sinceSeq` for Context Tasks card-event mirroring. */
  mirrorMessages(boardId: string, sinceSeq = 0): Message[] {
    return this.#atomically(() => {
      this.#ensureBoard(boardId);
      return this.#log().messages.filter((msg) => msg.seq > sinceSeq);
    });
  }

  /** Upgrades boards stored before v0.3.1. */
  #addMissingEpochColumn(): void {
    const columns = this.#sql.exec<{ name: string }>("PRAGMA table_info(boards)").toArray();
    if (columns.some(({ name }) => name === "epoch")) return;
    this.#sql.exec("ALTER TABLE boards ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1");
  }

  #atomically<T>(transition: () => T): T {
    return this.ctx.storage.transactionSync(transition);
  }

  #status(boardId: string): BoardStatus {
    return buildStatus(this.#ensureBoard(boardId), this.#agents(), this.#cursors(), this.#log(), this.#claims());
  }

  /** Creates the board if missing. A non-empty `title` or `baseCommit` replaces the stored one. */
  #ensureBoard(boardId: string, title?: string, baseCommit?: string): Board {
    this.#sql.exec(
      "INSERT INTO boards (id, title, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      boardId,
      boardId,
      now(),
    );
    if (title) this.#sql.exec("UPDATE boards SET title = ? WHERE id = ?", title, boardId);
    if (baseCommit) this.#sql.exec("UPDATE boards SET base_commit = ? WHERE id = ?", baseCommit, boardId);
    return this.#sql
      .exec<Board>("SELECT id, title, created_at, base_commit FROM boards WHERE id = ?", boardId)
      .one();
  }

  /** Expects `reply_to` and `supersedes` to have been checked against the board. */
  #append(boardId: string, draft: Draft): Message {
    this.#ensureBoard(boardId);
    const { last } = this.#sql
      .exec<{ last: number }>("SELECT COALESCE(MAX(seq), 0) AS last FROM messages")
      .one();
    const seq = last + 1;
    const msg: Message = {
      seq,
      id: `msg-${seq}`,
      board_id: boardId,
      channel: normalizeChannel(draft.channel),
      dm_to: draft.dm_to ?? null,
      thread_id: draft.thread_id ?? null,
      from: draft.from,
      kind: draft.kind,
      body: draft.body,
      mentions: draft.kind === "ack" ? [] : mergeMentions(draft.mentions ?? [], draft.body),
      ts: now(),
      reply_to: draft.reply_to ?? null,
      supersedes: draft.supersedes ?? null,
      superseded_by: null,
      resolution: draft.resolution ?? null,
      commit: draft.commit ?? null,
      resolved_by_seq: null,
    };
    this.#sql.exec(
      `INSERT INTO messages (seq, id, board_id, channel, dm_to, thread_id, from_agent, kind, body,
         mentions_json, reply_to, supersedes, resolution, commit_sha, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      msg.seq,
      msg.id,
      msg.board_id,
      msg.channel,
      msg.dm_to,
      msg.thread_id,
      msg.from,
      msg.kind,
      msg.body,
      JSON.stringify(msg.mentions),
      msg.reply_to,
      msg.supersedes,
      msg.resolution,
      msg.commit,
      msg.ts,
    );
    this.#touchAgent(draft.from, { status: isRoutineNote(msg) ? undefined : "active", commit: draft.commit });
    if (isReviewKind(msg.kind)) this.#reopenTargets(msg);
    return msg;
  }

  /**
   * Returns `ready` agents that a new review or blocker targets to `active`, so the board stops
   * reporting convergence before they next read it.
   */
  #reopenTargets(msg: Message): void {
    const log = this.#log();
    for (const agent of this.#agents()) {
      if (agent.status === "ready" && reviewTargets(msg, agent.handle, log)) {
        this.#sql.exec("UPDATE agents SET status = 'active' WHERE handle = ?", agent.handle);
      }
    }
  }

  #registerAgent(handle: string, patch: AgentPatch): Agent {
    this.#sql.exec(
      `INSERT INTO agents (handle, model, role, status, last_seen) VALUES (?, 'unknown', 'peer', 'active', ?)
       ON CONFLICT (handle) DO NOTHING`,
      handle,
      now(),
    );
    this.#touchAgent(handle, patch);
    return this.#agents().find((agent) => agent.handle === handle)!;
  }

  /** Heartbeats an agent that has already joined. Unknown handles are left unregistered. */
  #touchAgent(handle: string, patch: AgentPatch): void {
    this.#sql.exec(
      `UPDATE agents SET
         model = COALESCE(?, model),
         role = COALESCE(?, role),
         status = COALESCE(?, status),
         commit_sha = COALESCE(?, commit_sha),
         branch = COALESCE(?, branch),
         summary = COALESCE(?, summary),
         last_seen = ?
       WHERE handle = ?`,
      patch.model ?? null,
      patch.role ?? null,
      patch.status ?? null,
      patch.commit ?? null,
      patch.branch ?? null,
      patch.summary ?? null,
      now(),
      handle,
    );
  }

  /** Moves the cursor forward, never back, and returns where it ended up. */
  #advanceCursor(handle: string, seq: number): number {
    const current = this.#cursors().get(handle) ?? 0;
    if (seq <= current) return current;
    this.#sql.exec(
      `INSERT INTO cursors (agent, last_seq) VALUES (?, ?)
       ON CONFLICT (agent) DO UPDATE SET last_seq = excluded.last_seq`,
      handle,
      seq,
    );
    return seq;
  }

  #channelOf(seq: number): string | undefined {
    return this.#sql.exec<{ channel: string }>("SELECT channel FROM messages WHERE seq = ?", seq).toArray()[0]
      ?.channel;
  }

  #log(): Log {
    const rows = this.#sql.exec<MessageRow>("SELECT * FROM messages ORDER BY seq").toArray();
    return annotateMessages(
      rows.map((row) => ({
        seq: row.seq,
        id: row.id,
        board_id: row.board_id,
        channel: row.channel,
        dm_to: row.dm_to,
        thread_id: row.thread_id,
        from: row.from_agent,
        kind: row.kind,
        body: row.body,
        mentions: JSON.parse(row.mentions_json) as string[],
        ts: row.ts,
        reply_to: row.reply_to,
        supersedes: row.supersedes,
        superseded_by: null,
        resolution: row.resolution,
        commit: row.commit_sha,
        resolved_by_seq: null,
      })),
    );
  }

  #agents(): Agent[] {
    return this.#sql
      .exec<Agent>(
        `SELECT handle, model, role, status, last_seen, commit_sha AS "commit", summary, branch
         FROM agents ORDER BY rowid`,
      )
      .toArray();
  }

  #cursors(): Cursors {
    const rows = this.#sql.exec<{ agent: string; last_seq: number }>("SELECT agent, last_seq FROM cursors ORDER BY rowid");
    return new Map(rows.toArray().map((row) => [row.agent, row.last_seq]));
  }

  #claims(): Claim[] {
    return this.#sql.exec<Claim>("SELECT path, handle, note, ts FROM claims ORDER BY rowid").toArray();
  }
}
