# server/core

Config, logger, sqlite handle, encrypted secrets, event bus, RPC router and the Fastify HTTP/WebSocket server.

| file | purpose |
|---|---|
| `bootstrap.ts` | `loadConfig`, `createCore`, `startServer` (used by `src/index.ts`) |
| `config.ts` | env: `HIPIDE_PORT` (4317), `HIPIDE_HOST` (127.0.0.1), `HIPIDE_DATA_DIR` (~/.hipide), `HIPIDE_WEB_DIST`, `HIPIDE_PUBLIC_URL`, `HIPIDE_DEBUG` |
| `logger.ts` | coloured console + `dataDir/logs/server.log` (rotates at 5 MB, keeps 3) |
| `secrets.ts` | AES-256-GCM, key in `dataDir/master.key`, rows in table `secrets` |
| `bus.ts` / `rpc.ts` / `ws.ts` / `http.ts` | event bus, router, `/ws` transport, HTTP routes |

## WebSocket protocol (`/ws`)

JSON text frames only. Each connection gets a `clientId` (passed to handlers as `client.clientId`).

- Request (client → server): `{ "id": 1, "method": "settings.get", "params": {} }`
- Response: `{ "id": 1, "result": … }` or `{ "id": 1, "error": { "code": "…", "message": "…" } }`
  - `RpcError(code, msg)` thrown by a handler → that `code`
  - unknown method → `method_not_found`; any other exception → `internal` (logged server-side)
  - unparsable frame → `{ "id": null, "error": { "code": "bad_request" } }` (connection stays open)
  - a request without `id` is a notification: it runs, but no response is sent
- Push events (server → client): `{ "event": "settings.updated", "data": … }` – everything passed to `ctx.bus.emit`
- Keepalive: the server sends a ws ping every 25 s and drops sockets that miss a pong. `{ "id": n, "method": "ping" }` is answered with `{ "id": n, "result": { "pong": <ms> } }`.
- Backpressure: a socket with more than 16 MB queued is closed with code 1013; clients reconnect and refetch.

## HTTP

`GET /api/health`, `POST /api/attachments` (multipart field `file`, ≤ 100 MB), `GET /api/attachments/:id` (`?download=1` for attachment disposition). The built web UI is served from `webDistDir` with an SPA fallback to `index.html` (not for `/api`, `/ws`, `/mcp`).
CORS / WS origins allowed: localhost / 127.0.0.1 / [::1] on any port, `vscode-webview://`, `vscode-file://`, `file://`, `app://`, `null`, and the configured public URL.
