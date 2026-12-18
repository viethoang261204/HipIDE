/** Server core: config, db, logger, secrets, bus, rpc, http + lifecycle. */
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppContext } from "./context.ts";
import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { createSecretStore } from "./secrets.ts";
import { createEventBus } from "./bus.ts";
import { createRpcRouter } from "./rpc.ts";
import { createHttp, registerCoreRoutes } from "./http.ts";
import { registerWsRoute, type WsHub } from "./ws.ts";
import { RpcError } from "./context.ts";

export { loadConfig };

type CoreCtx = Pick<AppContext, "config" | "log" | "db" | "bus" | "rpc" | "http" | "secrets">;

interface CoreInternals {
  hub: WsHub;
  closeLog(): void;
}
const internals = new WeakMap<object, CoreInternals>();

function openDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = NORMAL");
  return db;
}

export async function createCore(config: AppContext["config"]): Promise<CoreCtx> {
  const log = createLogger(config.dataDir);
  process.on("unhandledRejection", (reason) => log.error("unhandled promise rejection", reason));
  process.on("uncaughtException", (err) => log.error("uncaught exception (server keeps running)", err));

  let db: DatabaseSync;
  const dbFile = path.join(config.dataDir, "hipide.db");
  try {
    db = openDb(dbFile);
  } catch (e) {
    log.error(`cannot open database ${dbFile}`, e);
    throw e;
  }
  const secrets = createSecretStore(db, config.dataDir);
  const bus = createEventBus(log);
  const rpc = createRpcRouter((m) => log.warn(`rpc method "${m}" registered twice; last handler wins`));
  const http = await createHttp(config, log);

  // ctx object handed back to index.ts; other services (repos...) are attached to it later.
  const ctx = { config, log, db, bus, rpc, http, secrets } as CoreCtx & Partial<AppContext>;
  const getCtx = () => ctx;

  const hub = registerWsRoute(http, { log, bus, rpc });
  registerCoreRoutes(http, config, log, getCtx);

  const repos = () => {
    if (!ctx.repos) throw new RpcError("not_ready", "Server is still starting");
    return ctx.repos;
  };
  rpc.register("system.info", () => ({ version: config.version, dataDir: config.dataDir, platform: process.platform, cwd: process.cwd() }));
  rpc.register("settings.get", () => repos().settings.get());
  rpc.register("settings.update", (patch) => {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new RpcError("bad_request", "settings.update expects an object");
    const next = repos().settings.update(patch);
    bus.emit("settings.updated", next);
    return next;
  });

  internals.set(ctx, { hub, closeLog: () => log.close() });
  log.info(`HipIDE core v${config.version} – data dir ${config.dataDir}`);
  return ctx;
}

export async function startServer(ctx: AppContext): Promise<void> {
  const { config, log, http, db } = ctx;
  const inner = internals.get(ctx);
  try {
    await http.listen({ port: config.port, host: config.host });
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "EADDRINUSE") {
      log.error(
        `Cổng ${config.port} đang được dùng (port in use). Có thể một HipIDE khác đang chạy – mở http://127.0.0.1:${config.port} hoặc đặt HIPIDE_PORT khác.`,
      );
    } else if (err.code === "EACCES") {
      log.error(`Không có quyền lắng nghe trên ${config.host}:${config.port}`);
    } else {
      log.error("failed to start HTTP server", err);
    }
    inner?.closeLog();
    process.exit(1);
  }

  const addr = http.server.address();
  const port = addr && typeof addr === "object" ? addr.port : config.port;
  const shownHost = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
  log.info(`HipIDE đang chạy tại http://${shownHost.includes(":") ? `[${shownHost}]` : shownHost}:${port}`);
  if (!config.webDistDir) log.info("web UI chưa build – dùng Vite dev server (apps/web) hoặc build apps/web");
  if (config.host !== "127.0.0.1" && config.host !== "localhost") {
    log.warn(`listening on ${config.host}: HipIDE has no authentication – expose only on trusted networks (${os.hostname()})`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      log.warn("forced exit");
      process.exit(1);
    }
    shuttingDown = true;
    log.info(`${signal} received, shutting down…`);
    const force = setTimeout(() => {
      log.warn("shutdown timed out, exiting");
      process.exit(0);
    }, 5000);
    force.unref();
    try {
      inner?.hub.closeAll(1001, "server shutting down");
      await http.close();
    } catch (e) {
      log.warn("error while closing http", e);
    }
    try {
      db.close();
    } catch {
      /* already closed */
    }
    inner?.closeLog();
    process.exit(0);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) {
    try {
      process.on(sig, () => void shutdown(sig));
    } catch {
      /* signal unsupported on this platform */
    }
  }
}
