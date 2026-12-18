/**
 * Minimal JSON-RPC client for `codex app-server` (stdio transport).
 *
 * Wire format (verified with codex-cli 0.177): one JSON object per line, no "jsonrpc" field.
 *   client → server request      {"id":1,"method":"initialize","params":{...}}
 *   server → client response     {"id":1,"result":{...}}  |  {"id":1,"error":{"code":-32600,"message":"..."}}
 *   client → server notification {"method":"initialized"}
 *   server → client notification {"method":"item/agentMessage/delta","params":{...},"emittedAtMs":...}
 *   server → client request      {"id":0,"method":"item/commandExecution/requestApproval","params":{...}}  → reply {"id":0,"result":{...}}
 */
import type { ChildProcess } from "node:child_process";
import { killTree, spawnCli } from "../util/cli.ts";

export class CodexRpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

export interface Notification {
  method: string;
  params: any;
}

export interface ServerRequest {
  id: number | string;
  method: string;
  params: any;
}

export type ServerRequestHandler = (req: ServerRequest) => Promise<unknown>;

interface Pending {
  resolve(v: any): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout | null;
  method: string;
}

export interface AppServerOptions {
  bin: string;
  env: Record<string, string>;
  cwd?: string;
  clientVersion: string;
  log?: (msg: string) => void;
}

export interface InitializeResult {
  userAgent: string;
  codexHome: string;
  platformFamily?: string;
  platformOs?: string;
}

export class CodexAppServer {
  private child: ChildProcess | null = null;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private notifListeners = new Set<(n: Notification) => void>();
  private requestHandler: ServerRequestHandler | null = null;
  private exitListeners = new Set<(err: Error) => void>();
  private stderrTail = "";
  private _closed = false;
  init: InitializeResult | null = null;

  constructor(private opts: AppServerOptions) {}

  get closed(): boolean {
    return this._closed;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  /** Spawn the process and perform the initialize handshake. */
  async start(timeoutMs = 30_000): Promise<InitializeResult> {
    const child = spawnCli(this.opts.bin, ["app-server"], { env: this.opts.env, cwd: this.opts.cwd });
    this.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => this.onData(d));
    child.stderr?.on("data", (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-8000);
    });
    child.stdin?.on("error", () => {
      /* EPIPE when the process died – handled by exit */
    });
    child.on("error", (e) => this.handleExit(e));
    child.on("close", (code, sig) => this.handleExit(new Error(`codex app-server exited (code ${code ?? "?"}${sig ? `, ${sig}` : ""})${this.stderrSummary()}`)));

    const res = await this.request<InitializeResult>(
      "initialize",
      {
        clientInfo: { name: "hipide", title: "HipIDE", version: this.opts.clientVersion },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
      timeoutMs,
    );
    this.notify("initialized");
    this.init = res;
    return res;
  }

  private stderrSummary(): string {
    const lines = this.stderrTail
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^WARNING: proceeding/.test(l));
    const tail = lines.slice(-4).join("\n");
    return tail ? `\n${tail}` : "";
  }

  private onData(d: string) {
    this.buf += d;
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        this.opts.log?.(`[codex] non-JSON line: ${line.slice(0, 200)}`);
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any) {
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === "string") {
      void this.handleServerRequest({ id: msg.id, method: msg.method, params: msg.params ?? {} });
      return;
    }
    if (hasId) {
      const p = this.pending.get(Number(msg.id));
      if (!p) return;
      this.pending.delete(Number(msg.id));
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(new CodexRpcError(Number(msg.error.code ?? -1), String(msg.error.message ?? "codex error"), msg.error.data));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === "string") {
      const n: Notification = { method: msg.method, params: msg.params ?? {} };
      for (const l of [...this.notifListeners]) {
        try {
          l(n);
        } catch (e) {
          this.opts.log?.(`[codex] notification listener threw: ${(e as Error).message}`);
        }
      }
    }
  }

  private async handleServerRequest(req: ServerRequest) {
    let result: unknown;
    try {
      if (!this.requestHandler) throw new CodexRpcError(-32601, `HipIDE cannot handle ${req.method}`);
      result = await this.requestHandler(req);
    } catch (e) {
      const code = e instanceof CodexRpcError ? e.code : -32603;
      this.write({ id: req.id, error: { code, message: (e as Error)?.message ?? String(e) } });
      return;
    }
    this.write({ id: req.id, result: result ?? {} });
  }

  private write(obj: unknown) {
    if (this._closed || !this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
    } catch {
      /* ignore – exit handler cleans up */
    }
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this._closed) return Promise.reject(new Error("codex app-server is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server: ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer, method });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    this.write(params === undefined ? { method } : { method, params });
  }

  onNotification(fn: (n: Notification) => void): () => void {
    this.notifListeners.add(fn);
    return () => this.notifListeners.delete(fn);
  }

  /** One handler for server → client requests (the pool routes by threadId). */
  setRequestHandler(fn: ServerRequestHandler) {
    this.requestHandler = fn;
  }

  onExit(fn: (err: Error) => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  private handleExit(err: Error): void {
    if (this._closed) return;
    this._closed = true;
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const l of [...this.exitListeners]) {
      try {
        l(err);
      } catch {
        /* ignore */
      }
    }
    this.exitListeners.clear();
    this.notifListeners.clear();
  }

  close() {
    if (this.child) {
      try {
        this.child.stdin?.end();
      } catch {
        /* ignore */
      }
      const c = this.child;
      setTimeout(() => killTree(c), 1500).unref?.();
    }
    this.handleExit(new Error("codex app-server closed"));
  }
}
