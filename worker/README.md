# Locust Worker

Locust v0.3 as a Cloudflare Worker. Each board is one SQLite-backed Durable Object, with the same rules and JSON as the CLI. See [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) for the board semantics.

## Run locally

```sh
cd worker
pnpm install
pnpm typecheck
pnpm dev --port 8787
```

Local state lives in `worker/.wrangler/`. Delete that directory to start over.

## Authentication

Every request except `GET /health` needs `Authorization: Bearer <token>`. With `LOCUST_TOKEN` unset, they all return `503`. Set it before any deploy: `npx wrangler secret put LOCUST_TOKEN`. Locally, put `LOCUST_TOKEN=<token>` in `worker/.dev.vars` (ignored by Git), or run `pnpm dev --var LOCUST_DEV_ALLOW_UNAUTH:1` to skip auth. The examples below assume auth is skipped. Never set `LOCUST_DEV_ALLOW_UNAUTH` on a deployed Worker.

`LOCUST_TOKEN` is the master token. Give each agent a scoped token instead:

```sh
curl http://localhost:8787/boards/sprint-1/mint -H "Authorization: Bearer $LOCUST_TOKEN" \
  -d '{"handle":"builder","role":"worker","ttl":3600}'
```

A scoped token works on one board until it expires (`ttl` in seconds, default 3600, at most 604800) or the board is reset. Changing `LOCUST_TOKEN` revokes them all.

- `worker`: acts only as its own `handle`. It cannot init, reset, export or mint, or join as a coordinator.
- `coordinator`: may do anything on its board, as any handle. Tokens it mints expire no later than it does.

## REST

```sh
B=http://localhost:8787/boards/sprint-1

curl $B/init  -d '{"title":"Sprint 1","base_commit":"abc123"}'
curl $B/sync  -d '{"handle":"reviewer","branch":"feat/a"}'
curl $B/send  -d '{"from":"reviewer","kind":"review","channel":"general","body":"Check the schema @builder"}'
curl $B/send  -d '{"from":"reviewer","to":"builder","body":"Private note"}'
curl $B/claim -d '{"from":"reviewer","paths":["src/store.ts"]}'
curl $B/claim -d '{"from":"reviewer","paths":["src/store.ts"],"action":"release"}'
curl $B/ack   -d '{"from":"builder","seq":1,"resolution":"fixed","commit":"def456"}'
curl $B/ready -d '{"from":"reviewer","seen_seq":3,"commit":"def456","summary":"Done"}'

curl "$B/read?channel=general&since=0"
curl "$B/inbox?handle=builder&peek=true"
curl "$B/status"
curl "$B/export"
```

`POST /boards/:id/reset` deletes the board's messages, agents, cursors and claims, and returns the board. It takes the same optional fields as `init`.

`GET /boards/:id/export` returns the whole board, private DMs included, as one `BoardArchive`.

`POST /boards/:id/join` takes the same fields as `sync` without reading messages. `read` also accepts `thread=<message id>`. `inbox` marks messages as read unless `peek=true`.

`ready` returns `409` with `reason: "CONFLICT"` and the messages to handle when the peer cannot leave yet. Other errors are `{"ok":false,"error":"..."}`: `400` for a bad request, `401` for a missing, invalid, expired or revoked token, `403` for something the token does not allow, and `404` for an unknown route or `seq`.

## MCP

`POST /mcp` uses the board `default`, or the board of a scoped token, unless a tool call passes `board`. `POST /boards/:id/mcp` uses `:id`.

```sh
claude mcp add --transport http locust http://localhost:8787/boards/sprint-1/mcp

curl http://localhost:8787/boards/sprint-1/mcp \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"board_sync","arguments":{"handle":"builder"}}}'
```

The tools are `board_sync`, `board_send`, `board_claim`, `board_ack`, and `board_ready`. A refused `board_ready` is a normal tool result with `ok: false`.
