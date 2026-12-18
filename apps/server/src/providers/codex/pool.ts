/**
 * One `codex app-server` process per account (CODEX_HOME + binary), started lazily, restarted after a crash,
 * shut down after a period without active runs. Notifications and server→client requests are routed to the
 * run that owns the thread (params.threadId; legacy requests use params.conversationId).
 */
import type { Logger } from "../../core/context.ts";
import { CodexAppServer, CodexRpcError, type Notification, type ServerRequest } from "./rpc.ts";
import { cliBinOf, codexEnv, poolKeyOf } from "./shared.ts";

const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const BUFFER_TTL_MS = 15_000;
const BUFFER_MAX = 200;

export interface ThreadSink {
  onNotification(n: Notification): void;
  onRequest(req: ServerRequest): Promise<unknown>;
  onExit(err: Error): void;
}

interface Entry {
  key: string;
  server: CodexAppServer | null;
  starting: Promise<CodexAppServer> | null;
  sinks: Map<string, ThreadSink>;
  /** notifications for threads nobody subscribed yet (e.g. events between thread/start's response and subscribe) */
  buffer: Array<{ at: number; threadId: string; n: Notification }>;
  leases: number;
  idleTimer: NodeJS.Timeout | null;
}

export interface Lease {
  server: CodexAppServer;
  /** route a thread's notifications / requests to this run; replays buffered notifications */
  subscribe(threadId: string, sink: ThreadSink): () => void;
  /** another run currently owns this thread */
  busy(threadId: string): boolean;
  release(): void;
}

function threadIdOf(params: any): string | null {
  if (!params || typeof params !== "object") return null;
  const t = params.threadId ?? params.conversationId ?? params.thread?.id;
  return typeof t === "string" ? t : null;
}

export class CodexPool {
  private entries = new Map<string, Entry>();

  constructor(private log: Logger, private clientVersion: string) {}

  private entryFor(options: Record<string, string>): Entry {
    const key = poolKeyOf(options);
    let e = this.entries.get(key);
    if (!e) {
      e = { key, server: null, starting: null, sinks: new Map(), buffer: [], leases: 0, idleTimer: null };
      this.entries.set(key, e);
    }
    return e;
  }

  private async ensure(e: Entry, options: Record<string, string>): Promise<CodexAppServer> {
    if (e.server && !e.server.closed) return e.server;
    if (e.starting) return e.starting;
    e.starting = (async () => {
      const server = new CodexAppServer({
        bin: cliBinOf(options),
        env: codexEnv(options),
        clientVersion: this.clientVersion,
        log: (m) => this.log.debug(m),
      });
      server.onNotification((n) => this.route(e, n));
      server.setRequestHandler((req) => {
        const tid = threadIdOf(req.params);
        const sink = tid ? e.sinks.get(tid) : undefined;
        if (!sink) {
          // nobody is running this thread any more – refuse safely
          if (/requestApproval$|Approval$/.test(req.method)) return Promise.resolve(declineFor(req.method));
          return Promise.reject(new CodexRpcError(-32601, `No active HipIDE run for ${req.method}`));
        }
        return sink.onRequest(req);
      });
      server.onExit((err) => {
        if (e.server === server) e.server = null;
        const sinks = [...e.sinks.values()];
        e.sinks.clear();
        e.buffer = [];
        if (sinks.length) this.log.warn(`[codex] app-server exited during ${sinks.length} run(s): ${err.message}`);
        for (const s of sinks) {
          try {
            s.onExit(err);
          } catch {
            /* ignore */
          }
        }
      });
      try {
        await server.start();
      } catch (err) {
        server.close();
        const tail = server.stderr.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim().split(/\r?\n/).slice(-3).join("\n");
        throw new Error(`Không khởi động được \`codex app-server\`: ${(err as Error).message}${tail && !(err as Error).message.includes(tail) ? `\n${tail}` : ""}`);
      }
      e.server = server;
      this.log.info(`[codex] app-server started (CODEX_HOME=${server.init?.codexHome ?? "?"})`);
      return server;
    })();
    try {
      return await e.starting;
    } finally {
      e.starting = null;
    }
  }

  private route(e: Entry, n: Notification) {
    const tid = threadIdOf(n.params);
    if (!tid) return;
    const sink = e.sinks.get(tid);
    if (sink) {
      sink.onNotification(n);
      return;
    }
    const now = Date.now();
    e.buffer.push({ at: now, threadId: tid, n });
    if (e.buffer.length > BUFFER_MAX || (e.buffer[0] && now - e.buffer[0].at > BUFFER_TTL_MS)) {
      e.buffer = e.buffer.filter((b) => now - b.at <= BUFFER_TTL_MS).slice(-BUFFER_MAX);
    }
  }

  async acquire(options: Record<string, string>): Promise<Lease> {
    const e = this.entryFor(options);
    e.leases++;
    if (e.idleTimer) {
      clearTimeout(e.idleTimer);
      e.idleTimer = null;
    }
    let server: CodexAppServer;
    try {
      server = await this.ensure(e, options);
    } catch (err) {
      this.releaseEntry(e);
      throw err;
    }
    let released = false;
    const subscribed = new Set<string>();
    return {
      server,
      subscribe: (threadId, sink) => {
        e.sinks.set(threadId, sink);
        subscribed.add(threadId);
        const replay = e.buffer.filter((b) => b.threadId === threadId);
        if (replay.length) {
          e.buffer = e.buffer.filter((b) => b.threadId !== threadId);
          for (const b of replay) sink.onNotification(b.n);
        }
        return () => {
          if (e.sinks.get(threadId) === sink) e.sinks.delete(threadId);
          subscribed.delete(threadId);
        };
      },
      busy: (threadId) => e.sinks.has(threadId) && !subscribed.has(threadId),
      release: () => {
        if (released) return;
        released = true;
        for (const t of subscribed) e.sinks.delete(t);
        this.releaseEntry(e);
      },
    };
  }

  private releaseEntry(e: Entry) {
    e.leases = Math.max(0, e.leases - 1);
    if (e.leases > 0) return;
    if (e.idleTimer) clearTimeout(e.idleTimer);
    e.idleTimer = setTimeout(() => {
      e.idleTimer = null;
      if (e.leases === 0 && e.server) {
        this.log.debug("[codex] closing idle app-server");
        e.server.close();
        e.server = null;
      }
    }, IDLE_SHUTDOWN_MS);
    e.idleTimer.unref?.();
  }

  /** Stop the process of an account (e.g. after a re-login so the new credentials are picked up). */
  reset(options: Record<string, string>) {
    const e = this.entries.get(poolKeyOf(options));
    if (e?.server && e.leases === 0) {
      e.server.close();
      e.server = null;
    }
  }

  closeAll() {
    for (const e of this.entries.values()) {
      if (e.idleTimer) clearTimeout(e.idleTimer);
      e.server?.close();
      e.server = null;
    }
    this.entries.clear();
  }
}

/** Safe "no" for an approval request nobody can answer. */
export function declineFor(method: string): unknown {
  if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "abort" };
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  return { decision: "decline" };
}
