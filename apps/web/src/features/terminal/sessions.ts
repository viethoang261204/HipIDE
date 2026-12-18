/**
 * Terminal session manager. xterm instances live at module level so they survive
 * the bottom panel being hidden / the TerminalPanel being unmounted. Only an explicit
 * close (or project removal) kills the backend pty and disposes the xterm.
 */
import { create } from "zustand";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { ID } from "@hipide/shared";
import { onEvent, rpc } from "@/lib/rpc";

export interface TermSession {
  /** local id (stable across restarts) */
  id: string;
  projectId: ID;
  title: string;
  /** backend terminal id, null while creating / after exit */
  termId: ID | null;
  status: "starting" | "running" | "exited" | "error";
  exitCode: number | null;
  error?: string;
  /** user renamed it: ignore shell title changes */
  renamed?: boolean;
}

interface TermState {
  sessions: TermSession[];
  /** active session per project */
  active: Record<ID, string>;
  patch(id: string, p: Partial<TermSession>): void;
  add(s: TermSession): void;
  remove(id: string): void;
  setActive(projectId: ID, id: string): void;
}

export const useTerminals = create<TermState>()((set) => ({
  sessions: [],
  active: {},
  patch: (id, p) => set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, ...p } : x)) })),
  add: (sess) => set((s) => ({ sessions: [...s.sessions, sess], active: { ...s.active, [sess.projectId]: sess.id } })),
  remove: (id) =>
    set((s) => {
      const gone = s.sessions.find((x) => x.id === id);
      const sessions = s.sessions.filter((x) => x.id !== id);
      const active = { ...s.active };
      if (gone && active[gone.projectId] === id) {
        const rest = sessions.filter((x) => x.projectId === gone.projectId);
        if (rest.length) active[gone.projectId] = rest[rest.length - 1].id;
        else delete active[gone.projectId];
      }
      return { sessions, active };
    }),
  setActive: (projectId, id) => set((s) => ({ active: { ...s.active, [projectId]: id } })),
}));

interface Live {
  term: Terminal;
  fit: FitAddon;
  /** element xterm renders into; re-parented into whichever container is visible */
  el: HTMLDivElement;
  opened: boolean;
}

const live = new Map<string, Live>();
/** backend termId -> local id */
const byTermId = new Map<ID, string>();
/** data that arrived before term.create resolved */
const early = new Map<ID, string[]>();
let counter = 0;

function cssVar(name: string, fallback: string) {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function terminalTheme(): ITheme {
  const light = document.documentElement.classList.contains("light");
  const bg = cssVar("--color-bg", "#191a1d");
  const fg = cssVar("--color-fg", "#e4e5e8");
  const accent = cssVar("--color-accent", "#86a9d4");
  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: light ? "#86a9d433" : "#86a9d455",
    black: light ? "#141824" : "#303237",
    red: "#ef4444",
    green: "#22c55e",
    yellow: "#f59e0b",
    blue: "#60a5fa",
    magenta: "#a9c0de",
    cyan: "#86a9d4",
    white: light ? "#5d667b" : "#c9cfdd",
    brightBlack: light ? "#5d667b" : "#8a8d95",
    brightRed: "#f87171",
    brightGreen: "#4ade80",
    brightYellow: "#d9b27c",
    brightBlue: "#a9c0de",
    brightMagenta: "#c4d2e6",
    brightCyan: "#cfd3dc",
    brightWhite: light ? "#141824" : "#ffffff",
  };
}

function ensureLive(id: string): Live {
  let l = live.get(id);
  if (l) return l;
  const term = new Terminal({
    fontFamily: cssVar("--font-mono", '"JetBrains Mono", "Cascadia Code", Consolas, monospace'),
    fontSize: 13,
    lineHeight: 1.2,
    cursorBlink: true,
    cursorStyle: "bar",
    scrollback: 5000,
    allowProposedApi: true,
    theme: terminalTheme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(
    new WebLinksAddon((_e, uri) => {
      window.open(uri, "_blank", "noopener,noreferrer");
    }),
  );
  const el = document.createElement("div");
  el.style.width = "100%";
  el.style.height = "100%";
  term.onData((data) => {
    const s = useTerminals.getState().sessions.find((x) => x.id === id);
    if (!s) return;
    if (s.status === "exited" || s.status === "error") {
      // Enter restarts a dead terminal
      if (data === "\r") void restartSession(id);
      return;
    }
    if (s.termId) rpc("term.input", { termId: s.termId, data }).catch(() => {});
  });
  term.onResize(({ cols, rows }) => {
    const s = useTerminals.getState().sessions.find((x) => x.id === id);
    if (s?.termId && s.status === "running") rpc("term.resize", { termId: s.termId, cols, rows }).catch(() => {});
  });
  term.onTitleChange((t) => {
    const s = useTerminals.getState().sessions.find((x) => x.id === id);
    if (s && !s.renamed && t) useTerminals.getState().patch(id, { title: t.slice(0, 40) });
  });
  l = { term, fit, el, opened: false };
  live.set(id, l);
  return l;
}

/** Attach the xterm of a session into a visible container. Returns a detach fn (does not dispose). */
export function attachSession(id: string, container: HTMLElement): () => void {
  const l = ensureLive(id);
  container.appendChild(l.el);
  if (!l.opened) {
    l.term.open(l.el);
    l.opened = true;
  }
  l.term.options.theme = terminalTheme();
  requestAnimationFrame(() => fitSession(id));
  return () => {
    if (l.el.parentElement === container) container.removeChild(l.el);
  };
}

export function fitSession(id: string) {
  const l = live.get(id);
  if (!l || !l.opened || !l.el.isConnected) return;
  if (l.el.clientWidth < 20 || l.el.clientHeight < 10) return;
  try {
    l.fit.fit();
  } catch {
    /* not rendered yet */
  }
}

export function focusSession(id: string) {
  live.get(id)?.term.focus();
}

export function clearSession(id: string) {
  live.get(id)?.term.clear();
}

function dims(id: string) {
  const l = live.get(id);
  if (l?.opened) {
    const d = l.fit.proposeDimensions();
    if (d && d.cols > 0 && d.rows > 0) return { cols: d.cols, rows: d.rows };
    return { cols: l.term.cols, rows: l.term.rows };
  }
  return { cols: 100, rows: 30 };
}

async function spawn(id: string) {
  const st = useTerminals.getState();
  const s = st.sessions.find((x) => x.id === id);
  if (!s) return;
  st.patch(id, { status: "starting", termId: null, exitCode: null, error: undefined });
  try {
    const { cols, rows } = dims(id);
    const { termId } = await rpc("term.create", { projectId: s.projectId, cols, rows });
    if (!useTerminals.getState().sessions.some((x) => x.id === id)) {
      // closed while starting
      rpc("term.kill", { termId }).catch(() => {});
      return;
    }
    byTermId.set(termId, id);
    useTerminals.getState().patch(id, { termId, status: "running" });
    const buf = early.get(termId);
    if (buf) {
      early.delete(termId);
      live.get(id)?.term.write(buf.join(""));
    }
    // sync size in case the panel was resized while spawning
    const l = live.get(id);
    if (l?.opened) {
      fitSession(id);
      rpc("term.resize", { termId, cols: l.term.cols, rows: l.term.rows }).catch(() => {});
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    useTerminals.getState().patch(id, { status: "error", error: msg });
    live.get(id)?.term.write(`\r\n\x1b[31mKhông thể mở terminal: ${msg}\x1b[0m\r\n\x1b[90mNhấn Enter để thử lại.\x1b[0m\r\n`);
  }
}

export async function createSession(projectId: ID): Promise<string> {
  const id = `t${Date.now().toString(36)}${counter++}`;
  const n = useTerminals.getState().sessions.filter((s) => s.projectId === projectId).length + 1;
  useTerminals.getState().add({ id, projectId, title: `Terminal ${n}`, termId: null, status: "starting", exitCode: null });
  ensureLive(id);
  // spawn after the first attach had a chance to size the terminal
  setTimeout(() => void spawn(id), 30);
  return id;
}

export async function restartSession(id: string) {
  const s = useTerminals.getState().sessions.find((x) => x.id === id);
  if (!s) return;
  if (s.termId) {
    byTermId.delete(s.termId);
    if (s.status === "running") rpc("term.kill", { termId: s.termId }).catch(() => {});
  }
  const l = live.get(id);
  if (l) {
    l.term.reset();
  }
  await spawn(id);
}

export function closeSession(id: string) {
  const s = useTerminals.getState().sessions.find((x) => x.id === id);
  if (s?.termId) {
    byTermId.delete(s.termId);
    if (s.status === "running") rpc("term.kill", { termId: s.termId }).catch(() => {});
  }
  const l = live.get(id);
  if (l) {
    l.el.remove();
    l.term.dispose();
    live.delete(id);
  }
  useTerminals.getState().remove(id);
}

export function renameSession(id: string, title: string) {
  const t = title.trim();
  if (t) useTerminals.getState().patch(id, { title: t, renamed: true });
}

/** re-apply theme to every terminal (light/dark switch) */
export function refreshThemes() {
  const theme = terminalTheme();
  for (const l of live.values()) l.term.options.theme = theme;
}

// ── global event routing (registered once) ──
let wired = false;
export function wireTerminalEvents() {
  if (wired) return;
  wired = true;
  onEvent("term.data", ({ termId, data }) => {
    const id = byTermId.get(termId);
    if (!id) {
      // may be data for a terminal whose create() hasn't resolved yet
      const arr = early.get(termId) ?? [];
      arr.push(data);
      if (arr.length < 500) early.set(termId, arr);
      // terminals of other windows also broadcast here: keep the buffer map bounded
      if (early.size > 50) early.delete(early.keys().next().value as ID);
      return;
    }
    live.get(id)?.term.write(data);
  });
  onEvent("term.exit", ({ termId, code }) => {
    const id = byTermId.get(termId);
    early.delete(termId);
    if (!id) return;
    byTermId.delete(termId);
    useTerminals.getState().patch(id, { status: "exited", exitCode: code });
    live
      .get(id)
      ?.term.write(`\r\n\x1b[90m[Tiến trình đã thoát${code != null ? ` với mã ${code}` : ""}. Nhấn Enter để khởi động lại]\x1b[0m\r\n`);
  });
  onEvent("project.removed", ({ id: projectId }) => {
    for (const s of useTerminals.getState().sessions.filter((x) => x.projectId === projectId)) closeSession(s.id);
  });
  // theme switch: html class changes
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(() => refreshThemes()).observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
  }
}
