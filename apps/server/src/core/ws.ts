/** WebSocket transport at /ws: RPC frames + pushed events. Protocol: see README.md. */
import type { FastifyInstance } from "fastify";
import { nanoid } from "nanoid";
import { RpcError, type Logger } from "./context.ts";
import type { CoreEventBus } from "./bus.ts";
import type { CoreRpcRouter } from "./rpc.ts";

/** minimal shape of a `ws` WebSocket (no @types/ws installed) */
interface Sock {
  readyState: number;
  bufferedAmount: number;
  send(data: string, cb?: (err?: Error) => void): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "message", fn: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): void;
  on(event: "pong" | "close", fn: () => void): void;
  on(event: "error", fn: (err: Error) => void): void;
}

const OPEN = 1;
const PING_INTERVAL_MS = 25_000;
/** if the socket has this many bytes queued it is considered too slow and gets disconnected (client reconnects + refetches) */
const MAX_BUFFERED = 16 * 1024 * 1024;

export interface WsHub {
  closeAll(code?: number, reason?: string): void;
  count(): number;
}

function toText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

export function registerWsRoute(app: FastifyInstance, deps: { log: Logger; bus: CoreEventBus; rpc: CoreRpcRouter }): WsHub {
  const { log, bus, rpc } = deps;
  const sockets = new Set<Sock>();

  app.get("/ws", { websocket: true }, (rawSocket: unknown, req) => {
    const socket = rawSocket as Sock;
    const clientId = nanoid(12);
    let alive = true;
    let dead = false;
    sockets.add(socket);
    log.debug(`ws client ${clientId} connected from ${req.ip}`);

    const kill = (why: string) => {
      if (dead) return;
      dead = true;
      log.warn(`ws client ${clientId} disconnected: ${why}`);
      try {
        socket.close(1013, why.slice(0, 120));
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          /* ignore */
        }
      }, 2000).unref();
    };

    const send = (frame: string) => {
      if (dead || socket.readyState !== OPEN) return;
      if (socket.bufferedAmount > MAX_BUFFERED) {
        kill("slow consumer (send buffer full)");
        return;
      }
      socket.send(frame, (err) => {
        if (err) log.debug(`ws send error (${clientId})`, err.message);
      });
    };

    const removeClient = bus.addClient({ id: clientId, send });

    const pinger = setInterval(() => {
      if (!alive) {
        log.debug(`ws client ${clientId} missed pong, terminating`);
        try {
          socket.terminate();
        } catch {
          /* ignore */
        }
        return;
      }
      alive = false;
      try {
        socket.ping();
      } catch {
        /* ignore */
      }
    }, PING_INTERVAL_MS);
    pinger.unref();

    socket.on("pong", () => {
      alive = true;
    });

    socket.on("message", (data, isBinary) => {
      alive = true;
      if (isBinary) return;
      let msg: { id?: unknown; method?: unknown; params?: unknown };
      try {
        msg = JSON.parse(toText(data));
      } catch {
        send(JSON.stringify({ id: null, error: { code: "bad_request", message: "Invalid JSON frame" } }));
        return;
      }
      if (!msg || typeof msg !== "object") return;
      const { id, method, params } = msg;
      // app-level ping for clients that cannot send ws pings
      if (method === "ping" || (msg as { type?: string }).type === "ping") {
        send(JSON.stringify({ id: id ?? null, result: { pong: Date.now() } }));
        return;
      }
      if (typeof method !== "string") {
        send(JSON.stringify({ id: id ?? null, error: { code: "bad_request", message: "Missing method" } }));
        return;
      }
      const started = Date.now();
      void rpc
        .dispatch(method, params, { clientId })
        .then(
          (result) => {
            if (id === undefined || id === null) return; // notification
            let frame: string;
            try {
              frame = JSON.stringify({ id, result: result === undefined ? null : result });
            } catch (e) {
              log.error(`rpc ${method}: result not serialisable`, e);
              frame = JSON.stringify({ id, error: { code: "internal", message: "Result is not serialisable" } });
            }
            send(frame);
          },
          (err: unknown) => {
            let code = "internal";
            let message: string;
            if (err instanceof RpcError) {
              code = err.code;
              message = err.message;
              if (code !== "method_not_found") log.debug(`rpc ${method} -> ${code}: ${message}`);
              else log.warn(`rpc: unknown method "${method}"`);
            } else {
              message = err instanceof Error ? err.message : String(err);
              log.error(`rpc ${method} failed after ${Date.now() - started}ms`, err);
            }
            if (id === undefined || id === null) return;
            send(JSON.stringify({ id, error: { code, message } }));
          },
        );
    });

    const cleanup = () => {
      dead = true;
      clearInterval(pinger);
      removeClient();
      sockets.delete(socket);
    };
    socket.on("close", () => {
      cleanup();
      log.debug(`ws client ${clientId} closed`);
    });
    socket.on("error", (err) => {
      log.debug(`ws client ${clientId} error`, err.message);
      cleanup();
    });
  });

  return {
    closeAll(code = 1001, reason = "server shutting down") {
      for (const s of sockets) {
        try {
          s.close(code, reason);
        } catch {
          /* ignore */
        }
      }
    },
    count: () => sockets.size,
  };
}
