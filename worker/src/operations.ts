import type { BoardDO, Env, UnknownSeq } from "./board_do";
import { isChannelKind, isValidId, isValidResolution, normalizeChannel, normalizeClaimPath } from "./model";
import type { AckResult, Agent, Board, BoardArchive, BoardStatus, ClaimResult, Draft, InboxResult } from "./model";
import type { Message, ReadResult, ReadyResult, SyncResult } from "./model";

/** A caller mistake in a request field or tool argument. */
export class ArgError extends Error {}

/** The caller named a message that is not on the board. */
export class UnknownSeqError extends Error {
  constructor(seq: number) {
    super(`seq #${seq} is not on this board`);
  }
}

export type Args = Readonly<Record<string, unknown>>;
type BoardStub = DurableObjectStub<BoardDO>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function optStr(args: Args, key: string): string | undefined {
  const value = args[key] ?? undefined;
  if (value !== undefined && typeof value !== "string") throw new ArgError(`${key} must be a string`);
  return value;
}

function required<T>(value: T | undefined, key: string): T {
  if (value === undefined) throw new ArgError(`${key} is required`);
  return value;
}

function optSeq(args: Args, key: string): number | undefined {
  const value = args[key] ?? undefined;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ArgError(`${key} must be a non-negative integer`);
  }
  return value;
}

function optBool(args: Args, key: string): boolean {
  const value = args[key] ?? false;
  if (typeof value !== "boolean") throw new ArgError(`${key} must be a boolean`);
  return value;
}

/** Reads a string array; a lone string counts as one element. */
function strList(args: Args, key: string): string[] {
  const value = args[key] ?? [];
  if (typeof value === "string") return [value];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ArgError(`${key} must be an array of strings`);
  }
  return value;
}

export function handleArg(args: Args, key: string): string {
  const handle = required(optStr(args, key), key);
  if (!isValidId(handle)) throw new ArgError(`invalid ${key}: ${handle}`);
  return handle;
}

function boardFields(args: Args) {
  return { title: optStr(args, "title"), base_commit: optStr(args, "base_commit") };
}

function agentFields(args: Args) {
  return {
    handle: handleArg(args, "handle"),
    model: optStr(args, "model"),
    role: optStr(args, "role"),
    branch: optStr(args, "branch"),
    commit: optStr(args, "commit"),
  };
}

function parseDraft(args: Args): Draft {
  const from = handleArg(args, "from");
  const kind = required(optStr(args, "kind"), "kind");
  const body = required(optStr(args, "body") ?? optStr(args, "message"), "body");
  if (!isChannelKind(kind) && kind !== "dm") {
    throw new ArgError(`invalid kind: ${kind} (expected post|dm|finding|review|blocker|decision|claim)`);
  }
  // `dm_to` is the wire name of the recipient. Ignoring it would publish a private message.
  const to = optStr(args, "to") ?? optStr(args, "dm_to");
  if (to !== undefined && !isValidId(to)) throw new ArgError(`invalid to: ${to}`);
  if (to === undefined && kind === "dm") throw new ArgError("to is required for kind dm");
  const channel = to === undefined ? (optStr(args, "channel") ?? "general") : "dm";
  if (normalizeChannel(channel) === "") throw new ArgError("channel is empty");
  return {
    channel,
    dm_to: to,
    thread_id: optStr(args, "thread_id") ?? optStr(args, "thread"),
    from,
    kind: to !== undefined && kind === "post" ? "dm" : kind,
    body,
    mentions: strList(args, "mentions"),
    reply_to: optSeq(args, "reply_to"),
    supersedes: optSeq(args, "supersedes"),
  };
}

function known<T extends object>(result: T | UnknownSeq): T {
  if ("unknown_seq" in result) throw new UnknownSeqError(result.unknown_seq);
  return result;
}

export function openBoard(env: Env, boardId: string): Operations {
  if (!isValidId(boardId)) throw new ArgError(`invalid board id: ${boardId}`);
  return new Operations(env.BOARD_DO.getByName(boardId), boardId);
}

/** Validates untyped arguments, then calls the board. REST and MCP both go through here. */
export class Operations {
  constructor(
    private readonly stub: BoardStub,
    private readonly boardId: string,
  ) {}

  async init(args: Args): Promise<Board> {
    return this.stub.init(this.boardId, boardFields(args));
  }

  async reset(args: Args): Promise<Board> {
    return this.stub.reset(this.boardId, boardFields(args));
  }

  async join(args: Args): Promise<Agent> {
    return this.stub.join(this.boardId, agentFields(args));
  }

  async sync(args: Args): Promise<SyncResult> {
    return this.stub.sync(this.boardId, {
      ...agentFields(args),
      peek: optBool(args, "peek"),
      include_superseded: optBool(args, "include_superseded"),
    });
  }

  async send(args: Args): Promise<Message> {
    return known<Message>(await this.stub.send(this.boardId, parseDraft(args)));
  }

  async claim(args: Args): Promise<ClaimResult> {
    const from = handleArg(args, "from");
    const path = optStr(args, "path");
    const paths = path === undefined ? strList(args, "paths") : [...strList(args, "paths"), path];
    if (paths.length === 0) throw new ArgError("at least one path is required");
    if (paths.some((raw) => normalizeClaimPath(raw) === "")) throw new ArgError("claim path is empty");
    const action = optStr(args, "action") ?? "claim";
    if (action !== "claim" && action !== "release") {
      throw new ArgError(`invalid action: ${action} (expected claim|release)`);
    }
    return this.stub.claim(this.boardId, { from, paths, action, note: optStr(args, "note") });
  }

  async ack(args: Args): Promise<AckResult> {
    const from = handleArg(args, "from");
    const seq = required(optSeq(args, "seq"), "seq");
    const resolution = optStr(args, "resolution") ?? "accepted";
    if (!isValidResolution(resolution)) {
      throw new ArgError(`invalid resolution: ${resolution} (expected accepted|fixed|withdrawn|wontfix)`);
    }
    return known<AckResult>(
      await this.stub.ack(this.boardId, {
        from,
        seq,
        resolution,
        commit: optStr(args, "commit"),
        note: optStr(args, "note"),
      }),
    );
  }

  async ready(args: Args): Promise<ReadyResult> {
    return this.stub.ready(this.boardId, {
      from: handleArg(args, "from"),
      seen_seq: required(optSeq(args, "seen_seq"), "seen_seq"),
      branch: optStr(args, "branch"),
      commit: optStr(args, "commit"),
      summary: optStr(args, "summary"),
    });
  }

  async read(args: Args): Promise<ReadResult> {
    return this.stub.read(this.boardId, {
      channel: required(optStr(args, "channel"), "channel"),
      since: optSeq(args, "since"),
      thread_id: optStr(args, "thread_id") ?? optStr(args, "thread"),
    });
  }

  async inbox(args: Args): Promise<InboxResult> {
    return this.stub.inbox(this.boardId, { handle: handleArg(args, "handle"), peek: optBool(args, "peek") });
  }

  async status(): Promise<BoardStatus> {
    return this.stub.status(this.boardId);
  }

  async export(): Promise<BoardArchive> {
    return this.stub.export(this.boardId);
  }
}
