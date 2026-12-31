import { AuthError, authenticate, authorizeAction, authorizeBoard, mintToken } from "./auth";
import type { Env } from "./board_do";
import { getTaskDeliveryReadiness, readTaskMirror, readyTaskPeer } from "./context_tasks";
import { handleMcp } from "./mcp";
import { VERSION } from "./model";
import { ArgError, UnknownSeqError, isRecord, openBoard } from "./operations";
import type { Args, Operations } from "./operations";

export { BoardDO } from "./board_do";
export {
  evaluateDeliveryReadiness,
  getTaskDeliveryReadiness,
  openTaskBoard,
  projectCardMirror,
  readTaskMirror,
  readyTaskPeer,
  taskBoardId,
} from "./context_tasks";
export type {
  CardMirrorBatch,
  CardMirrorEvent,
  ContextDeliverPayload,
  ContextTaskHooks,
  PeerDeliverable,
  TaskDeliveryReadiness,
  TaskReadyResponse,
} from "./context_tasks";

const DEFAULT_BOARD = "default";

type Route = { method: "GET" | "POST"; run: (board: Operations, args: Args) => Promise<object> };

const ROUTES = new Map<string, Route>([
  ["init", { method: "POST", run: (board, args) => board.init(args) }],
  ["reset", { method: "POST", run: (board, args) => board.reset(args) }],
  ["join", { method: "POST", run: (board, args) => board.join(args) }],
  ["sync", { method: "POST", run: (board, args) => board.sync(args) }],
  ["send", { method: "POST", run: (board, args) => board.send({ ...args, kind: args.kind ?? "post" }) }],
  ["claim", { method: "POST", run: (board, args) => board.claim(args) }],
  ["ack", { method: "POST", run: (board, args) => board.ack(args) }],
  ["ready", { method: "POST", run: (board, args) => board.ready(args) }],
  ["read", { method: "GET", run: (board, args) => board.read(args) }],
  ["inbox", { method: "GET", run: (board, args) => board.inbox(args) }],
  ["status", { method: "GET", run: (board) => board.status() }],
  ["export", { method: "GET", run: (board) => board.export() }],
]);

const errorResponse = (status: number, error: string, headers?: HeadersInit): Response =>
  Response.json({ ok: false, error }, { status, headers });

const methodNotAllowed = (allow: string): Response =>
  errorResponse(405, `method not allowed; use ${allow}`, { Allow: allow });

/** An empty body is allowed, since `init` and `reset` need no fields. */
async function bodyArgs(request: Request): Promise<Args> {
  const bytes = await request.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ArgError("request body must be UTF-8");
  }
  if (text.trim() === "") return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ArgError("request body is not valid JSON");
  }
  if (!isRecord(body)) throw new ArgError("request body must be a JSON object");
  return body;
}

function singleParam(params: URLSearchParams, key: string): string | null {
  if (params.getAll(key).length > 1) throw new ArgError(`${key} may only be specified once`);
  return params.get(key);
}

/** Gives numeric and boolean query parameters their JSON types; the rest stay strings. */
function queryArgs(params: URLSearchParams): Args {
  const args: Record<string, unknown> = Object.fromEntries(params);
  const since = singleParam(params, "since");
  if (since !== null && /^\d+$/.test(since)) args.since = Number(since);
  const peek = singleParam(params, "peek");
  if (peek === "true" || peek === "false") args.peek = peek === "true";
  return args;
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return Response.json({ ok: true, service: "locust-worker", version: VERSION });
  }
  const principal = await authenticate(request, env);

  const [, taskId, taskAction] = /^\/tasks\/([^/]+)\/([^/]+)$/.exec(url.pathname) ?? [];
  if (taskId !== undefined && taskAction !== undefined) {
    authorizeBoard(principal, taskId);
    if (taskAction === "mirror") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      authorizeAction(principal, "mirror");
      const rawSince = singleParam(url.searchParams, "since");
      const since = rawSince === null ? 0 : /^\d+$/.test(rawSince) ? Number(rawSince) : NaN;
      if (!Number.isSafeInteger(since)) throw new ArgError("since must be a non-negative integer");
      return Response.json(await readTaskMirror(env, taskId, since));
    }
    if (taskAction === "delivery") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      authorizeAction(principal, "delivery");
      return Response.json(await getTaskDeliveryReadiness(env, taskId));
    }
    if (taskAction === "ready") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const args = await bodyArgs(request);
      authorizeAction(principal, "ready", args);
      const result = await readyTaskPeer(env, taskId, args);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }
    return errorResponse(404, "not found");
  }

  const [, boardId, action] = /^\/boards\/([^/]+)\/([^/]+)$/.exec(url.pathname) ?? [];
  if (boardId !== undefined) authorizeBoard(principal, boardId);
  if (url.pathname === "/mcp" || action === "mcp") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const defaultBoard = principal.kind === "scoped" ? principal.claims.board : DEFAULT_BOARD;
    return handleMcp(request, env, principal, boardId ?? defaultBoard);
  }
  if (boardId !== undefined && action === "mint") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    authorizeAction(principal, "mint");
    return Response.json(await mintToken(env, principal, boardId, await bodyArgs(request)));
  }
  const target = action === undefined ? undefined : ROUTES.get(action);
  if (boardId === undefined || action === undefined || target === undefined) return errorResponse(404, "not found");
  if (request.method !== target.method) return methodNotAllowed(target.method);

  const board = openBoard(env, boardId);
  const args = target.method === "GET" ? queryArgs(url.searchParams) : await bodyArgs(request);
  authorizeAction(principal, action, args);
  const result = await target.run(board, args);
  const refused = action === "ready" && "ok" in result && result.ok === false;
  return Response.json(result, { status: refused ? 409 : 200 });
}

async function respond(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (error) {
    if (error instanceof AuthError) {
      const headers = error.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined;
      return errorResponse(error.status, error.message, headers);
    }
    if (error instanceof ArgError) return errorResponse(400, error.message);
    if (error instanceof UnknownSeqError) return errorResponse(404, error.message);
    console.error({ message: "request failed", method: request.method, error: String(error) });
    return errorResponse(500, "internal error");
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const response = await respond(request, env);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  },
} satisfies ExportedHandler<Env>;
