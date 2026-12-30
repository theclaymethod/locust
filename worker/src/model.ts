// Port of `src/model.blood`: wire types and pure board rules. Field order matches the Blood
// structs so both implementations serialize identically.

export const VERSION = "0.3.0";

export type Board = {
  id: string;
  title: string;
  created_at: string;
  base_commit: string | null;
};

export type Agent = {
  handle: string;
  model: string;
  role: string;
  status: string;
  last_seen: string;
  commit: string | null;
  summary: string | null;
  branch: string | null;
};

/** `superseded_by` and `resolved_by_seq` are derived by `annotateMessages` and never stored. */
export type Message = {
  seq: number;
  id: string;
  board_id: string;
  channel: string;
  dm_to: string | null;
  thread_id: string | null;
  from: string;
  kind: string;
  body: string;
  mentions: string[];
  ts: string;
  reply_to: number | null;
  supersedes: number | null;
  superseded_by: number | null;
  resolution: string | null;
  commit: string | null;
  resolved_by_seq: number | null;
};

/** Caller-supplied half of a `Message`; the board assigns `seq`, `id`, and `ts`. */
export type Draft = {
  channel: string;
  dm_to?: string;
  thread_id?: string;
  from: string;
  kind: string;
  body: string;
  mentions?: string[];
  reply_to?: number;
  supersedes?: number;
  resolution?: string;
  commit?: string;
};

export type Cursor = { agent: string; last_seq: number };

export type Cursors = ReadonlyMap<string, number>;

export type Claim = { path: string; handle: string; note: string | null; ts: string };

/** `path` is the broadest claimed path containing every claim in `claims`. */
export type ClaimConflict = { path: string; holders: string[]; claims: Claim[] };

export type ClaimAction = "claim" | "release";

export type ClaimResult = {
  board_id: string;
  handle: string;
  action: ClaimAction;
  paths: string[];
  claims: Claim[];
  claim_conflicts: ClaimConflict[];
};

/** `open_reviews_remaining` counts the items still open against the acking handle. */
export type AckResult = {
  seq: number;
  ack_seq: number;
  from: string;
  resolution: string;
  commit: string | null;
  note: string | null;
  open_reviews_remaining: number;
};

export type ReadyResult = {
  ok: boolean;
  reason: "CONFLICT" | null;
  handle: string;
  seen_seq: number;
  last_seq: number;
  branch: string | null;
  commit: string | null;
  summary: string | null;
  converged: boolean;
  missed: Message[];
  open_reviews: Message[];
  fyi: Message[];
};

export type Peer = {
  handle: string;
  role: string;
  status: string;
  last_seq: number;
  branch: string | null;
  commit: string | null;
};

export type SyncResult = {
  board_id: string;
  handle: string;
  base_commit: string | null;
  cursor_before: number;
  cursor_after: number;
  last_seq: number;
  peek: boolean;
  action_required: Message[];
  fyi: Message[];
  superseded_omitted: number;
  open_reviews: Message[];
  claim_conflicts: ClaimConflict[];
  peers: Peer[];
};

export type SendResult = {
  seq: number;
  id: string;
  last_seq: number;
  channel: string;
  kind: string;
  supersedes: number | null;
};

export type ReadResult = {
  board_id: string;
  channel: string;
  since: number;
  thread_id: string | null;
  warning: string | null;
  messages: Message[];
};

export type InboxResult = {
  board_id: string;
  agent: string;
  cursor_before: number;
  cursor_after: number;
  peek: boolean;
  messages: Message[];
};

export type AgentStatus = {
  handle: string;
  model: string;
  role: string;
  status: string;
  last_seen: string;
  last_seq: number;
  unread_count: number;
  branch: string | null;
  commit: string | null;
  summary: string | null;
  unread_action_required: number;
  unread_fyi: number;
  open_review_count: number;
};

export type BoardStatus = {
  board: Board;
  message_count: number;
  last_seq: number;
  agents: AgentStatus[];
  blockers: Message[];
  decisions: Message[];
  base_commit: string | null;
  post_count: number;
  dm_count: number;
  open_reviews: Message[];
  claims: Claim[];
  claim_conflicts: ClaimConflict[];
  converged: boolean;
  blocking_reasons: string[];
};

/** A complete snapshot of one board. `merge_table` repeats the non-coordinator rows of `status.agents`. */
export type BoardArchive = {
  schema_version: number;
  exported_at: string;
  board: Board;
  status: BoardStatus;
  cursors: Cursor[];
  messages: Message[];
  merge_table: AgentStatus[];
};

const ARCHIVE_SCHEMA_VERSION = 1;
const MAX_LISTED_MESSAGES = 5;
const REVIEW_KINDS = ["review", "blocker"];
/** Kinds a channel post may carry. `dm` needs a recipient and `ack` needs a target seq. */
const CHANNEL_KINDS = ["post", "finding", "decision", "claim", ...REVIEW_KINDS];
const RESOLUTIONS = ["accepted", "fixed", "withdrawn", "wontfix"];

export const isChannelKind = (kind: string): boolean => CHANNEL_KINDS.includes(kind);
export const isReviewKind = (kind: string): boolean => REVIEW_KINDS.includes(kind);
export const isValidResolution = (resolution: string): boolean => RESOLUTIONS.includes(resolution);
export const isValidId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** `#physics`, `##Physics`, and ` physics ` all name the channel `physics`. */
export function normalizeChannel(raw: string): string {
  return asciiLower(raw.trim().replace(/^#+/, "").trim());
}

/** Trims whitespace, leading `./`, and trailing `/`. The repository root stays `.`. */
export function normalizeClaimPath(raw: string): string {
  let path = raw.trim();
  if (path === "./") return ".";
  while (path.startsWith("./")) path = path.slice(2);
  while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

/** Ignores email-like text, where `@` follows an identifier character. */
function extractMentions(body: string): string[] {
  return [...body.matchAll(/(?<![A-Za-z0-9_-])@([A-Za-z0-9_-]+)/g)].map((match) => match[1]!);
}

function extractSeqRefs(body: string): number[] {
  return [...body.matchAll(/(?<![A-Za-z0-9_-])#([0-9]+)/g)].map((match) => Number(match[1]));
}

export function mergeMentions(explicit: string[], body: string): string[] {
  const named = explicit.map((raw) => raw.trim().replace(/^@/, "")).filter((handle) => handle !== "");
  return [...new Set([...extractMentions(body), ...named])];
}

/** An annotated message log. Only `annotateMessages` builds one, so rules never see raw rows. */
export type Log = {
  readonly messages: readonly Message[];
  readonly authors: ReadonlyMap<number, string>;
  readonly lastSeq: number;
};

/** Derives `superseded_by` and `resolved_by_seq` from later messages. The latest reference wins. */
export function annotateMessages(messages: readonly Message[]): Log {
  const superseded = new Map<number, number>();
  const resolved = new Map<number, number>();
  const authors = new Map<number, string>();
  let lastSeq = 0;
  for (const msg of messages) {
    authors.set(msg.seq, msg.from);
    lastSeq = Math.max(lastSeq, msg.seq);
    if (msg.supersedes !== null && msg.supersedes < msg.seq) superseded.set(msg.supersedes, msg.seq);
    if (msg.kind === "ack" && msg.reply_to !== null && msg.reply_to < msg.seq) {
      resolved.set(msg.reply_to, msg.seq);
    }
  }
  return {
    messages: messages.map((msg) => ({
      ...msg,
      superseded_by: superseded.get(msg.seq) ?? null,
      resolved_by_seq: resolved.get(msg.seq) ?? null,
    })),
    authors,
    lastSeq,
  };
}

function repliesTo(msg: Message, handle: string, log: Log): boolean {
  return msg.reply_to !== null && log.authors.get(msg.reply_to) === handle;
}

/**
 * True when the body of `msg` mentions, as `#<seq>`, a message written by `handle`. Only
 * reviews act on this: people cite seqs in routine notes without asking for anything.
 */
function cites(msg: Message, handle: string, log: Log): boolean {
  return extractSeqRefs(msg.body).some((seq) => log.authors.get(seq) === handle);
}

/**
 * True when a `review` or `blocker` needs an answer from `handle`. One that names nobody
 * targets every peer.
 */
export function reviewTargets(msg: Message, handle: string, log: Log): boolean {
  if (!isReviewKind(msg.kind) || msg.from === handle) return false;
  if (msg.dm_to !== null) return msg.dm_to === handle;
  if (msg.mentions.includes(handle)) return true;
  if (msg.mentions.length === 0 && msg.reply_to === null) return true;
  return repliesTo(msg, handle, log) || cites(msg, handle, log);
}

export function isDecision(msg: Message): boolean {
  return msg.kind === "decision" || normalizeChannel(msg.channel) === "decisions";
}

/** True for a channel note that asks nothing of anyone, so a `ready` sender can stay ready. */
export function isRoutineNote(msg: Message): boolean {
  return (
    (msg.kind === "post" || msg.kind === "finding") &&
    msg.dm_to === null &&
    !isDecision(msg) &&
    msg.mentions.length === 0 &&
    msg.supersedes === null &&
    msg.reply_to === null
  );
}

function isOpenReview(msg: Message): boolean {
  return isReviewKind(msg.kind) && msg.resolved_by_seq === null && msg.superseded_by === null;
}

/**
 * True when `handle` must read `msg` before it can leave the board. A DM between two other
 * peers never qualifies, even if it mentions `handle`, because its body is private. A review
 * that names nobody stops qualifying once anyone resolves or supersedes it.
 */
export function isActionRequiredFor(msg: Message, handle: string, log: Log): boolean {
  if (msg.from === handle || msg.kind === "ack") return false;
  if (msg.dm_to !== null) return msg.dm_to === handle;
  if (msg.mentions.includes(handle) || isDecision(msg)) return true;
  return (isOpenReview(msg) && reviewTargets(msg, handle, log)) || repliesTo(msg, handle, log);
}

export function openReviewsFor(log: Log, handle: string): Message[] {
  return log.messages.filter((msg) => isOpenReview(msg) && reviewTargets(msg, handle, log));
}

function pathContains(outer: string, inner: string): boolean {
  return outer === inner || outer === "." || inner.startsWith(`${outer}/`) || inner.startsWith(`${outer}::`);
}

function claimsOverlap(a: Claim, b: Claim): boolean {
  return a.handle !== b.handle && (pathContains(a.path, b.path) || pathContains(b.path, a.path));
}

/** Groups overlapping claims from distinct handles under their broadest claimed path. */
export function findClaimConflicts(claims: Claim[]): ClaimConflict[] {
  const contested = claims.filter((claim) => claims.some((other) => claimsOverlap(claim, other)));
  const paths = [...new Set(contested.map((claim) => claim.path))];
  const roots = paths.filter((path) => !paths.some((other) => other !== path && pathContains(other, path)));
  return roots.map((path) => {
    const members = contested.filter((claim) => pathContains(path, claim.path));
    return { path, holders: [...new Set(members.map((claim) => claim.handle))], claims: members };
  });
}

export function isCoordinator(role: string): boolean {
  return asciiLower(role.trim()) === "coordinator";
}

function messagePlace(msg: Message): string {
  return msg.dm_to === null ? `#${msg.channel}` : `dm->${msg.dm_to}`;
}

function unreadReason(handle: string, messages: readonly Message[]): string {
  const labels = messages
    .slice(0, MAX_LISTED_MESSAGES)
    .map((msg) => `#${msg.seq} ${messagePlace(msg)} [${msg.kind}]`);
  if (messages.length > MAX_LISTED_MESSAGES) labels.push("...");
  const noun = messages.length === 1 ? "message" : "messages";
  return `${handle}: ${messages.length} unread blocking ${noun} (${labels.join(", ")})`;
}

/**
 * Lists everything that stops the board from converging; the board has converged when the list
 * is empty. Every non-coordinator peer must be ready with nothing unread that needs it, and no
 * review or claim conflict may be open. `unreadBlocking` maps a handle to those unread messages.
 */
function findBlockingReasons(
  roster: readonly AgentStatus[],
  unreadBlocking: ReadonlyMap<string, Message[]>,
  openReviews: readonly Message[],
  conflicts: readonly ClaimConflict[],
): string[] {
  const reasons: string[] = [];
  const peers = roster.filter((agent) => !isCoordinator(agent.role));
  if (peers.length === 0) reasons.push("no non-coordinator peers have joined");
  for (const { handle, status } of peers) {
    if (status !== "ready") reasons.push(`${handle}: status is ${status} (not ready)`);
    const messages = unreadBlocking.get(handle) ?? [];
    if (messages.length > 0) reasons.push(unreadReason(handle, messages));
  }
  for (const msg of openReviews) {
    reasons.push(`open ${msg.kind} #${msg.seq} (${messagePlace(msg)} from ${msg.from})`);
  }
  for (const { path, holders } of conflicts) reasons.push(`claim conflict on ${path} (${holders.join(", ")})`);
  for (const { handle, role, open_review_count } of roster) {
    if (isCoordinator(role) && open_review_count > 0) {
      reasons.push(`coordinator ${handle}: ${open_review_count} open review(s)`);
    }
  }
  return reasons;
}

/**
 * True if `msg` belongs in `handle`'s inbox when reading after `since`. Private DMs between
 * other peers are never leaked.
 */
export function isVisibleToInbox(msg: Message, handle: string, since: number): boolean {
  if (msg.seq <= since || msg.from === handle) return false;
  return msg.dm_to === null || msg.dm_to === handle;
}

export function buildStatus(board: Board, agents: Agent[], cursors: Cursors, log: Log, claims: Claim[]): BoardStatus {
  const { messages } = log;
  const unreadBlocking = new Map<string, Message[]>();
  const roster = agents.map((agent): AgentStatus => {
    const cursor = cursors.get(agent.handle) ?? 0;
    const unread = messages.filter((msg) => isVisibleToInbox(msg, agent.handle, cursor));
    const blocking = unread.filter((msg) => isActionRequiredFor(msg, agent.handle, log));
    unreadBlocking.set(agent.handle, blocking);
    return {
      handle: agent.handle,
      model: agent.model,
      role: agent.role,
      status: agent.status,
      last_seen: agent.last_seen,
      last_seq: cursor,
      unread_count: unread.length,
      branch: agent.branch,
      commit: agent.commit,
      summary: agent.summary,
      unread_action_required: blocking.length,
      unread_fyi: unread.length - blocking.length,
      open_review_count: openReviewsFor(log, agent.handle).length,
    };
  });
  const dmCount = messages.filter((msg) => msg.dm_to !== null).length;
  const openReviews = messages.filter(isOpenReview);
  const conflicts = findClaimConflicts(claims);
  const blockingReasons = findBlockingReasons(roster, unreadBlocking, openReviews, conflicts);
  return {
    board,
    message_count: messages.length,
    last_seq: log.lastSeq,
    agents: roster,
    blockers: messages.filter((msg) => msg.kind === "blocker"),
    decisions: messages.filter((msg) => msg.dm_to === null && isDecision(msg)),
    base_commit: board.base_commit,
    post_count: messages.length - dmCount,
    dm_count: dmCount,
    open_reviews: openReviews,
    claims,
    claim_conflicts: conflicts,
    converged: blockingReasons.length === 0,
    blocking_reasons: blockingReasons,
  };
}

export function buildArchive(exportedAt: string, status: BoardStatus, cursors: Cursors, log: Log): BoardArchive {
  return {
    schema_version: ARCHIVE_SCHEMA_VERSION,
    exported_at: exportedAt,
    board: status.board,
    status,
    cursors: [...cursors].map(([agent, last_seq]) => ({ agent, last_seq })),
    messages: [...log.messages],
    merge_table: status.agents.filter((agent) => !isCoordinator(agent.role)),
  };
}

/** Explains an empty channel, so a mistyped name is not mistaken for silence. */
export function emptyChannelWarning(log: Log, channel: string): string | null {
  const known = new Set(log.messages.filter((msg) => msg.dm_to === null).map((msg) => normalizeChannel(msg.channel)));
  if (known.has(channel)) return null;
  const warning = `channel '${channel}' has 0 messages`;
  return known.size === 0 ? warning : `${warning}; known channels: ${[...known].join(", ")}`;
}

/** Expects `channel` already normalized. */
export function matchesChannel(msg: Message, channel: string, since: number, threadId?: string): boolean {
  if (msg.dm_to !== null || normalizeChannel(msg.channel) !== channel || msg.seq <= since) return false;
  return threadId === undefined || msg.id === threadId || msg.thread_id === threadId;
}
