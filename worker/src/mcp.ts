import { authorizeAction, authorizeBoard } from "./auth";
import type { Principal } from "./auth";
import type { Env } from "./board_do";
import { VERSION, isChannelKind } from "./model";
import type { SendResult } from "./model";
import { ArgError, UnknownSeqError, isRecord, openBoard, optStr } from "./operations";
import type { Args, Operations } from "./operations";

const INITIALIZE_RESULT = {
  protocolVersion: "2024-11-05",
  capabilities: { tools: {} },
  serverInfo: { name: "locust", version: VERSION },
};

const string = (description?: string) => ({ type: "string", description });
const flag = (description?: string) => ({ type: "boolean", description });
const sequence = (description?: string) => ({ type: "integer", minimum: 0, description });
const strings = (description: string) => ({ type: "array", items: string(), description });
const choice = (values: string[], description?: string) => ({ type: "string", enum: values, description });

type Field = ReturnType<typeof string | typeof flag | typeof sequence | typeof strings | typeof choice>;

function tool<P extends Record<string, Field>>(
  name: string,
  description: string,
  properties: P,
  required: (keyof P)[],
) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: { board: string(), ...properties }, required, additionalProperties: false },
  };
}

const TOOLS = [
  tool(
    "board_sync",
    "Join or heartbeat, then return everything unread: action_required, fyi, open_reviews, claim_conflicts, peers, base_commit, last_seq. Call at the start of each turn. Advances your cursor unless peek.",
    {
      handle: string("Your handle"),
      model: string(),
      role: string("Use coordinator to be left out of convergence"),
      branch: string("Branch you are working on"),
      commit: string(),
      peek: flag(),
      include_superseded: flag("Keep superseded messages in fyi"),
    },
    ["handle"],
  ),
  tool(
    "board_send",
    "Post to a channel, or privately to one peer when to is set. A review or blocker stays open until board_ack; one that names nobody targets every peer.",
    {
      from: string(),
      kind: choice(["post", "dm", "finding", "review", "blocker", "decision", "claim"]),
      body: string(),
      channel: string("Default general; ignored when to is set"),
      to: string("Recipient handle; required for dm"),
      thread_id: string(),
      reply_to: sequence("seq being answered"),
      supersedes: sequence("seq this message replaces"),
      mentions: strings("Handles, added to @mentions in body"),
    },
    ["from", "kind", "body"],
  ),
  tool(
    "board_claim",
    "Claim files or symbols before editing, or release them. Advisory: overlaps come back in claim_conflicts and block convergence.",
    {
      from: string(),
      paths: strings("src/a.rs, src/, or src/a.rs::symbol"),
      action: choice(["claim", "release"]),
      note: string(),
    },
    ["from", "paths"],
  ),
  tool(
    "board_ack",
    "Resolve an open review or blocker.",
    {
      from: string(),
      seq: sequence(),
      resolution: choice(["accepted", "fixed", "withdrawn", "wontfix"], "Default accepted"),
      commit: string("Resolving commit SHA"),
      note: string(),
    },
    ["from", "seq"],
  ),
  tool(
    "board_ready",
    "Exit barrier: call last, with last_seq from board_sync as seen_seq. ok:false (CONFLICT) lists missed messages and open_reviews to handle before retrying. Afterwards, a new review that targets you makes you active again, as does sending anything except a plain post or finding that names nobody.",
    {
      from: string(),
      seen_seq: sequence(),
      branch: string(),
      commit: string(),
      summary: string(),
    },
    ["from", "seen_seq"],
  ),
];

type ToolHandler = (board: Operations, args: Args) => Promise<object>;

const TOOL_HANDLERS = new Map<string, ToolHandler>([
  ["board_sync", (board, args) => board.sync(args)],
  ["board_send", sendSummary],
  ["board_claim", (board, args) => board.claim(args)],
  ["board_ack", (board, args) => board.ack(args)],
  ["board_ready", (board, args) => board.ready(args)],
]);

/** v0.1 tools, not advertised by `tools/list` but still answered. */
const LEGACY_TOOL_HANDLERS = new Map<string, ToolHandler>([
  ["board_init", (board, args) => board.init(args)],
  ["board_join", (board, args) => board.join(args)],
  ["board_post", legacySend("channel")],
  ["board_dm", legacySend("to")],
  ["board_read", (board, args) => board.read(args)],
  ["board_inbox", (board, args) => board.inbox(args)],
  ["board_status", (board) => board.status()],
]);

async function sendSummary(board: Operations, args: Args): Promise<SendResult> {
  const { seq, id, channel, kind, supersedes } = await board.send(args);
  return { seq, id, last_seq: seq, channel, kind, supersedes };
}

function legacySend(field: "channel" | "to"): ToolHandler {
  return async (board, args) => {
    const { message, from, thread } = args;
    const kind = field === "to" ? "dm" : optStr(args, "kind") ?? "post";
    if (args[field] == null) throw new ArgError(`${field} is required`);
    if (message == null) throw new ArgError("message is required");
    if (field === "channel" && !isChannelKind(kind)) {
      throw new ArgError(`invalid kind: ${kind} (expected post|finding|review|blocker|claim|decision)`);
    }
    return board.send({ [field]: args[field], message, from, thread, kind });
  };
}

type RpcId = string | number | null;

const rpcResult = (id: RpcId, result: object) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolResult = (text: string, isError: boolean) => ({ content: [{ type: "text", text }], isError });

/** The REST action a tool performs, so both transports share one policy. */
function toolAction(name: string): string {
  return name === "board_post" || name === "board_dm" ? "send" : name.replace(/^board_/, "");
}

/** Throws when the frame is a tool call the token does not allow. */
function authorizeFrame(principal: Principal, defaultBoard: string, frame: unknown): void {
  if (!isRecord(frame) || frame.method !== "tools/call" || !isRecord(frame.params)) return;
  const { name, arguments: rawArgs } = frame.params;
  if (typeof name !== "string") return;
  const args = isRecord(rawArgs) ? rawArgs : {};
  authorizeBoard(principal, args.board ?? defaultBoard);
  if (TOOL_HANDLERS.has(name) || LEGACY_TOOL_HANDLERS.has(name)) {
    authorizeAction(principal, toolAction(name), args);
  }
}

/** A failed tool call is reported to the caller as a tool result, not as a protocol error. */
async function callTool(env: Env, defaultBoard: string, name: string, args: Args): Promise<object> {
  try {
    const board = openBoard(env, optStr(args, "board") ?? defaultBoard);
    const handler = TOOL_HANDLERS.get(name) ?? LEGACY_TOOL_HANDLERS.get(name);
    if (handler === undefined) return toolResult(`unknown tool: ${name}`, true);
    return toolResult(JSON.stringify(await handler(board, args)), false);
  } catch (error) {
    if (error instanceof ArgError || error instanceof UnknownSeqError) return toolResult(error.message, true);
    throw error;
  }
}

/** Returns undefined for notifications, which must not receive a response. */
async function answer(env: Env, defaultBoard: string, request: unknown): Promise<object | undefined> {
  if (!isRecord(request)) return rpcError(null, -32600, "Invalid Request");
  if (!("id" in request)) return undefined;
  const id = typeof request.id === "string" || typeof request.id === "number" ? request.id : null;
  const { method, params } = request;
  if (typeof method !== "string") return rpcError(id, -32600, "Invalid Request: missing method");

  switch (method) {
    case "initialize":
      return rpcResult(id, INITIALIZE_RESULT);
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      if (!isRecord(params)) return rpcError(id, -32602, "Invalid params");
      if (typeof params.name !== "string") return rpcError(id, -32602, "Invalid params: missing tool name");
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        return rpcResult(id, await callTool(env, defaultBoard, params.name, args));
      } catch (error) {
        console.error({ message: "MCP tool call failed", tool: params.name, error: String(error) });
        return rpcError(id, -32603, "Internal error");
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * Stateless Streamable HTTP: every POST is answered with plain JSON, never an SSE stream. A batch
 * holding one forbidden call is refused with HTTP 403 before any of it runs.
 */
export async function handleMcp(
  request: Request,
  env: Env,
  principal: Principal,
  defaultBoard: string,
): Promise<Response> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  for (const frame of Array.isArray(payload) ? payload : [payload]) {
    authorizeFrame(principal, defaultBoard, frame);
  }
  if (!Array.isArray(payload)) {
    const reply = await answer(env, defaultBoard, payload);
    return reply === undefined ? new Response(null, { status: 202 }) : Response.json(reply);
  }
  if (payload.length === 0) return Response.json(rpcError(null, -32600, "Invalid Request"), { status: 400 });
  const replies: object[] = [];
  for (const item of payload) {
    const reply = await answer(env, defaultBoard, item);
    if (reply !== undefined) replies.push(reply);
  }
  return replies.length === 0 ? new Response(null, { status: 202 }) : Response.json(replies);
}
