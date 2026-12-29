/**
 * Interactive terminals backed by @lydell/node-pty. Output is batched (~8ms) into "term.data" events.
 */
import { createRequire } from "node:module";
import type { IPty } from "@lydell/node-pty";
import type { TerminalInfo } from "@hipide/shared";
import type { EventBus, Logger } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import { killTree, resolveTerminalShell } from "./exec.ts";

type PtyModule = typeof import("@lydell/node-pty");
const require = createRequire(import.meta.url);
let ptyMod: PtyModule | null | undefined;
let ptyLoadError = "";
function loadPty(): PtyModule | null {
  if (ptyMod !== undefined) return ptyMod;
  try {
    ptyMod = require("@lydell/node-pty") as PtyModule;
  } catch (e: any) {
    ptyMod = null;
    ptyLoadError = String(e?.message ?? e);
  }
  return ptyMod;
}

const FLUSH_MS = 8;
const MAX_BATCH = 256 * 1024;
/** output kept per terminal, to show it again after the page reloads */
const MAX_SCROLLBACK = 256 * 1024;

interface Term {
  id: string;
  projectId: string;
  shell: string;
  pty: IPty;
  buf: string;
  past: string;
  timer: NodeJS.Timeout | null;
  exited: boolean;
}

export class TerminalManager {
  private terms = new Map<string, Term>();
  private seq = 0;

  constructor(private bus: EventBus, private log: Logger) {
    const killAll = () => this.killAll();
    process.once("exit", killAll);
  }

  create(projectId: string, cwd: string, cols: number, rows: number, shell?: string): { termId: string; shell: string } {
    const pty = loadPty();
    if (!pty) throw new RpcError("pty_unavailable", `Terminal support is unavailable (node-pty failed to load: ${ptyLoadError})`);
    const { file, args } = resolveTerminalShell(shell);
    const id = `t${Date.now().toString(36)}${(++this.seq).toString(36)}`;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.TERM_PROGRAM = "HipIDE";
    env.CHERE_INVOKING = "1";
    let p: IPty;
    try {
      p = pty.spawn(file, args, {
        name: "xterm-256color",
        cols: clampDim(cols, 80),
        rows: clampDim(rows, 24),
        cwd,
        env,
      });
    } catch (e: any) {
      throw new RpcError("term_spawn_failed", `Failed to start shell ${file}: ${e?.message ?? e}`);
    }
    const name = file.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
    const term: Term = { id, projectId, shell: name, pty: p, buf: "", past: "", timer: null, exited: false };
    this.terms.set(id, term);
    p.onData((d) => {
      term.buf += d;
      if (term.buf.length >= MAX_BATCH) this.flush(term);
      else if (!term.timer) term.timer = setTimeout(() => this.flush(term), FLUSH_MS);
    });
    p.onExit(({ exitCode }) => {
      term.exited = true;
      this.flush(term);
      this.terms.delete(id);
      this.bus.emit("term.exit", { termId: id, code: typeof exitCode === "number" ? exitCode : null });
    });
    return { termId: id, shell: name };
  }

  list(projectId: string): TerminalInfo[] {
    return [...this.terms.values()]
      .filter((t) => t.projectId === projectId && !t.exited)
      .map((t) => {
        this.flush(t); // so nothing in `data` is sent a second time
        return { termId: t.id, shell: t.shell, data: t.past };
      });
  }

  private flush(term: Term): void {
    if (term.timer) clearTimeout(term.timer);
    term.timer = null;
    if (!term.buf) return;
    const data = term.buf;
    term.buf = "";
    term.past = (term.past + data).slice(-MAX_SCROLLBACK);
    this.bus.emit("term.data", { termId: term.id, data });
  }

  private get(termId: string): Term {
    const t = this.terms.get(termId);
    if (!t) throw new RpcError("term_not_found", `Terminal not found or already exited: ${termId}`);
    return t;
  }

  input(termId: string, data: string): void {
    this.get(termId).pty.write(data);
  }

  resize(termId: string, cols: number, rows: number): void {
    const t = this.get(termId);
    try {
      t.pty.resize(clampDim(cols, 80), clampDim(rows, 24));
    } catch (e) {
      this.log.debug("[workspace] pty resize failed", e);
    }
  }

  kill(termId: string): void {
    const t = this.terms.get(termId);
    if (!t) return;
    this.terms.delete(termId);
    const pid = t.pty.pid;
    try {
      t.pty.kill();
    } catch {
      /* already dead */
    }
    if (process.platform === "win32") killTree(pid);
    if (!t.exited) {
      this.flush(t);
      // node-pty's onExit may not fire after kill on every platform; make sure the UI hears about it
      setTimeout(() => {
        if (!t.exited) {
          t.exited = true;
          this.bus.emit("term.exit", { termId, code: null });
        }
      }, 300);
    }
  }

  killProject(projectId: string): void {
    for (const t of [...this.terms.values()]) if (t.projectId === projectId) this.kill(t.id);
  }

  killAll(): void {
    for (const t of [...this.terms.values()]) {
      const pid = t.pty.pid;
      try {
        t.pty.kill();
      } catch {
        /* ignore */
      }
      if (process.platform === "win32") killTree(pid);
      if (t.timer) clearTimeout(t.timer);
    }
    this.terms.clear();
  }
}

function clampDim(n: number, fallback: number): number {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v > 0 ? Math.min(v, 1000) : fallback;
}
