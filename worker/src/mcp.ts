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

const TOOLS = [
  {
    name: "board_sync",
    description: "Join or heartbeat, then return everything unread: action_required, fyi, open_reviews, claim_conflicts, peers, base_commit, last_seq. Call at the start of each turn. Advances your cursor unless peek.",
    inputSchema: {
      type: "object",
      properties: {
        board: {
          type: "string"
        },
        handle: {
          type: "string",
          description: "Your handle"
        },
        model: {
          type: "string"
        },
        role: {
          type: "string",
          description: "Use coordinator to be left out of convergence"
        },
        branch: {
          type: "string",
          description: "Branch you are working on"
        },
        commit: {
          type: "string"
        },
        peek: {
          type: "boolean"
        },
        include_superseded: {
          type: "boolean",
          description: "Keep superseded messages in fyi"
        }
      },
      required: [
        "handle"
      ],
      additionalProperties: false
    }
  },
  {
    name: "board_send",
    description: "Post to a channel, or privately to one peer when to is set. A review or blocker stays open until board_ack; one that names nobody targets every peer.",
    inputSchema: {
      type: "object",
      properties: {
        board: {
          type: "string"
        },
        from: {
          type: "string"
        },
        kind: {
          type: "string",
          enum: [
            "post",
            "dm",
            "finding",
            "review",
            "blocker",
            "decision",
            "claim"
          ]
        },
        body: {
          type: "string"
        },
        channel: {
          type: "string",
          description: "Default general; ignored when to is set"
        },
        to: {
          type: "string",
          description: "Recipient handle; required for dm"
        },
        thread_id: {
          type: "string"
        },
        reply_to: {
          type: "integer",
          minimum: 0,
          description: "seq being answered"
        },
        supersedes: {
          type: "integer",
          minimum: 0,
          description: "seq this message replaces"
        },
        mentions: {
          type: "array",
          items: {
            type: "string"
          },
          description: "Handles, added to @mentions in body"
        }
      },
      required: [
        "from",
        "kind",
        "body"
      ],
      additionalProperties: false
    }
  },
  {
    name: "board_claim",
    description: "Claim files or symbols before editing, or release them. Advisory: overlaps come back in claim_conflicts and block convergence.",
    inputSchema: {
      type: "object",
      properties: {
        board: {
          type: "string"
        },
        from: {
          type: "string"
        },
        paths: {
          type: "array",
          items: {
            type: "string"
          },
          description: "src/a.rs, src/, or src/a.rs::symbol"
        },
        action: {
          type: "string",
          enum: [
            "claim",
            "release"
          ]
        },
        note: {
          type: "string"
        }
      },
      required: [
        "from",
        "paths"
      ],
      additionalProperties: false
    }
  },
  {
    name: "board_ack",
    description: "Resolve an open review or blocker.",
    inputSchema: {
      type: "object",
      properties: {
        board: {
          type: "string"
        },
        from: {
          type: "string"
        },
        seq: {
          type: "integer",
          minimum: 0
        },
        resolution: {
          type: "string",
          enum: [
            "accepted",
            "fixed",
            "withdrawn",
            "wontfix"
          ],
          description: "Default accepted"
        },
        commit: {
          type: "string",
          description: "Resolving commit SHA"
        },
        note: {
          type: "string"
        }
      },
      required: [
        "from",
        "seq"
      ],
      additionalProperties: false
    }
  },
  {
    name: "board_ready",
    description: "Exit barrier: call last, with last_seq from board_sync as seen_seq. ok:false (CONFLICT) lists missed messages and open_reviews to handle before retrying. Sending anything afterwards, or a new review that targets you, makes you active again.",
    inputSchema: {
      type: "object",
      properties: {
        board: {
          type: "string"
        },
        from: {
          type: "string"
        },
        seen_seq: {
          type: "integer",
          minimum: 0
        },
        branch: {
          type: "string"
        },
        commit: {
          type: "string"
        },
        summary: {
          type: "string"
        }
      },
      required: [
        "from",
        "seen_seq"
      ],
      additionalProperties: false
    }
  }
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
  ["board_post", legacyPost],
  ["board_dm", legacyDm],
  ["board_read", (board, args) => board.read(args)],
  ["board_inbox", (board, args) => board.inbox(args)],
  ["board_status", (board) => board.status()],
]);

async function sendSummary(board: Operations, args: Args): Promise<SendResult> {
  const { seq, id, channel, kind, supersedes } = await board.send(args);
  return { seq, id, last_seq: seq, channel, kind, supersedes };
}

async function legacyPost(board: Operations, args: Args): Promise<object> {
  const { channel, message, from, thread } = args;
  const kind = optStr(args, "kind") ?? "post";
  if (channel == null) throw new ArgError("channel is required");
  if (message == null) throw new ArgError("message is required");
  if (!isChannelKind(kind)) {
    throw new ArgError(`invalid kind: ${kind} (expected post|finding|review|blocker|claim|decision)`);
  }
  return board.send({ channel, message, from, thread, kind });
}

async function legacyDm(board: Operations, args: Args): Promise<object> {
  const { to, message, from, thread } = args;
  if (to == null) throw new ArgError("to is required");
  if (message == null) throw new ArgError("message is required");
  return board.send({ to, message, from, thread, kind: "dm" });
}

type RpcId = string | number | null;

const rpcResult = (id: RpcId, result: object) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolResult = (text: string, isError: boolean) => ({ content: [{ type: "text", text }], isError });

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

/** Stateless Streamable HTTP: every POST is answered with plain JSON, never an SSE stream. */
export async function handleMcp(request: Request, env: Env, defaultBoard: string): Promise<Response> {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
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
