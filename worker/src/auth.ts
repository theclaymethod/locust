import type { Env } from "./board_do";
import { isCoordinator, isValidId } from "./model";
import { ArgError, handleArg, optStr } from "./operations";
import type { Args } from "./operations";

const TOKEN_PREFIX = "loc1";
const KEY_CONTEXT = "locust-scoped-token-v1:";
const DEFAULT_TTL_SECONDS = 3600;
const MAX_TTL_SECONDS = 604_800;

export type TokenRole = "worker" | "coordinator";

export type Claims = {
  v: 1;
  board: string;
  handle: string | null;
  role: TokenRole;
  epoch: number;
  iat: number;
  exp: number;
};

export type Principal = { kind: "master" } | { kind: "scoped"; claims: Claims };

export type MintResult = {
  token: string;
  board_id: string;
  handle: string | null;
  role: TokenRole;
  epoch: number;
  expires_at: string;
  ttl_seconds: number;
};

/** 401 means the credential is unusable; 403 means it is valid but does not allow the request. */
export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    message: string,
  ) {
    super(message);
  }
}

const unauthorized = (message: string): AuthError => new AuthError(401, message);
const forbidden = (message: string): AuthError => new AuthError(403, message);

const encoder = new TextEncoder();
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function base64urlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64urlDecode(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  try {
    return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

async function signingKey(masterToken: string): Promise<CryptoKey> {
  const derived = await crypto.subtle.digest("SHA-256", encoder.encode(KEY_CONTEXT + masterToken));
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signToken(masterToken: string, claims: Claims): Promise<string> {
  const signed = `${TOKEN_PREFIX}.${base64urlEncode(encoder.encode(JSON.stringify(claims)))}`;
  const signature = await crypto.subtle.sign("HMAC", await signingKey(masterToken), encoder.encode(signed));
  return `${signed}.${base64urlEncode(new Uint8Array(signature))}`;
}

function parseClaims(payload: Uint8Array): Claims | undefined {
  let value: Partial<Claims> | null;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)) as Partial<Claims> | null;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { v, board, handle, role, epoch, iat, exp } = value;
  if (v !== 1 || typeof board !== "string" || !isValidId(board)) return undefined;
  if (role !== "worker" && role !== "coordinator") return undefined;
  if (handle === null ? role === "worker" : typeof handle !== "string" || !isValidId(handle)) return undefined;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return undefined;
  return value as Claims;
}

async function verifyToken(masterToken: string, token: string): Promise<Claims> {
  const [prefix, payload, signature, ...rest] = token.split(".");
  if (prefix !== TOKEN_PREFIX || payload === undefined || signature === undefined || rest.length > 0) {
    throw unauthorized("missing or invalid bearer token");
  }
  const payloadBytes = base64urlDecode(payload);
  const signatureBytes = base64urlDecode(signature);
  if (payloadBytes === undefined || signatureBytes === undefined) throw unauthorized("malformed token");
  const signed = encoder.encode(`${prefix}.${payload}`);
  if (!(await crypto.subtle.verify("HMAC", await signingKey(masterToken), signatureBytes, signed))) {
    throw unauthorized("invalid token signature");
  }
  const claims = parseClaims(payloadBytes);
  if (claims === undefined) throw unauthorized("malformed token");
  if (nowSeconds() >= claims.exp) throw unauthorized("token expired");
  return claims;
}

/** Hashing first gives `timingSafeEqual` equal-length inputs without revealing the token's length. */
async function isMasterToken(presented: string, masterToken: string): Promise<boolean> {
  const [actual, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(masterToken)),
  ]);
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function masterTokenOf(env: Env): string | undefined {
  return env.LOCUST_TOKEN?.trim() ? env.LOCUST_TOKEN : undefined;
}

/** Identifies the caller, or throws. Without `LOCUST_TOKEN` it refuses everyone unless dev mode is on. */
export async function authenticate(request: Request, env: Env): Promise<Principal> {
  const masterToken = masterTokenOf(env);
  if (masterToken === undefined) {
    if (env.LOCUST_DEV_ALLOW_UNAUTH === "1" || env.LOCUST_DEV_ALLOW_UNAUTH === "true") return { kind: "master" };
    throw new AuthError(
      503,
      "server misconfigured: LOCUST_TOKEN is not set (set LOCUST_TOKEN secret or LOCUST_DEV_ALLOW_UNAUTH=1 for local dev)",
    );
  }
  const presented = /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (presented === undefined) throw unauthorized("missing or invalid bearer token");
  if (await isMasterToken(presented, masterToken)) return { kind: "master" };

  const claims = await verifyToken(masterToken, presented);
  if (claims.epoch !== (await env.BOARD_DO.getByName(claims.board).epoch(claims.board))) {
    throw unauthorized("token revoked (board epoch changed)");
  }
  return { kind: "scoped", claims };
}

export function authorizeBoard(principal: Principal, boardId: unknown): void {
  if (principal.kind === "scoped" && boardId !== principal.claims.board) {
    throw forbidden(`this token is only valid for board '${principal.claims.board}'`);
  }
}

/** What a worker token may do, and which argument must name its own handle. Anything unlisted is refused. */
const WORKER_ACTIONS = new Map<string, "handle" | "from" | null>([
  ["join", "handle"],
  ["sync", "handle"],
  ["inbox", "handle"],
  ["send", "from"],
  ["claim", "from"],
  ["ack", "from"],
  ["ready", "from"],
  ["read", null],
  ["status", null],
  ["mirror", null],
  ["delivery", null],
]);

/** Applies role and handle limits. Pair it with `authorizeBoard`, which checks the board. */
export function authorizeAction(principal: Principal, action: string, args: Args = {}): void {
  if (principal.kind === "master" || principal.claims.role === "coordinator") return;
  const handleField = WORKER_ACTIONS.get(action);
  if (handleField === undefined) throw forbidden(`worker tokens cannot ${action}`);
  if (handleField === null) return;
  if (args[handleField] !== principal.claims.handle) {
    throw forbidden(`${handleField} must be '${principal.claims.handle}' for this token`);
  }
  if (handleField === "handle" && typeof args.role === "string" && isCoordinator(args.role)) {
    throw forbidden("worker tokens cannot take the coordinator role");
  }
}

function ttlArg(args: Args): number {
  const ttl = args.ttl ?? DEFAULT_TTL_SECONDS;
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_TTL_SECONDS) {
    throw new ArgError(`ttl must be an integer from 1 to ${MAX_TTL_SECONDS} seconds`);
  }
  return ttl;
}

/** Expects the caller to be authorized for `mint` on `boardId`. */
export async function mintToken(env: Env, principal: Principal, boardId: string, args: Args): Promise<MintResult> {
  if (!isValidId(boardId)) throw new ArgError(`invalid board id: ${boardId}`);
  const role = optStr(args, "role") ?? "worker";
  if (role !== "worker" && role !== "coordinator") {
    throw new ArgError(`invalid role: ${role} (expected worker|coordinator)`);
  }
  const handle = role === "worker" || args.handle != null ? handleArg(args, "handle") : null;
  const ttl = ttlArg(args);
  const masterToken = masterTokenOf(env);
  if (masterToken === undefined) throw new AuthError(503, "mint needs LOCUST_TOKEN to sign tokens");

  const epoch = await env.BOARD_DO.getByName(boardId).ensureEpoch(boardId);
  const iat = nowSeconds();
  let exp = iat + ttl;
  if (principal.kind === "scoped") {
    // A reset may have landed since authentication. A revoked token must not obtain a current one.
    if (epoch !== principal.claims.epoch) throw unauthorized("token revoked (board epoch changed)");
    exp = Math.min(exp, principal.claims.exp);
    if (iat >= exp) throw unauthorized("token expired");
  }
  return {
    token: await signToken(masterToken, { v: 1, board: boardId, handle, role, epoch, iat, exp }),
    board_id: boardId,
    handle,
    role,
    epoch,
    expires_at: new Date(exp * 1000).toISOString(),
    ttl_seconds: exp - iat,
  };
}
