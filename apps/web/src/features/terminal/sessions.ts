/**
 * Terminal session manager. xterm instances live at module level so they survive
 * the bottom panel being hidden / the TerminalPanel being unmounted. Only an explicit
 * close (or project removal) kills the backend pty and disposes the xterm.
 */
import { create } from "zustand";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { ID } from "@hipide/shared";
import { onEvent, rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore } from "@/stores/data";

export interface TermSession {
  /** local id (stable across restarts) */
  id: string;
  projectId: ID;
  title: string;
  /** terminals of one group are shown side by side */
  group: string;
  /** what the user picked; undefined = the default shell */
  shellId?: string;
  /** name of the program that runs, e.g. "powershell" */
  shell: string;
  cwd?: string;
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
  /** the find box is open */
  finding: boolean;
  patch(id: string, p: Partial<TermSession>): void;
  add(s: TermSession): void;
  remove(id: string): void;
  setActive(projectId: ID, id: string): void;
}

export const useTerminals = create<TermState>()((set) => ({
  sessions: [],
  active: {},
  finding: false,
  patch: (id, p) => set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, ...p } : x)) })),
  add: (sess) => set((s) => ({ sessions: [...s.sessions, sess], active: { ...s.active, [sess.projectId]: sess.id } })),
  remove: (id) =>
    set((s) => {
      const gone = s.sessions.find((x) => x.id === id);
      const sessions = s.sessions.filter((x) => x.id !== id);
      const active = { ...s.active };
      if (gone && active[gone.projectId] === id) {
        const rest = sessions.filter((x) => x.projectId === gone.projectId);
        const next = rest.findLast((x) => x.group === gone.group) ?? rest.at(-1);
        if (next) active[gone.projectId] = next.id;
        else delete active[gone.projectId];
      }
      return { sessions, active };
    }),
  setActive: (projectId, id) => set((s) => (s.active[projectId] === id ? s : { active: { ...s.active, [projectId]: id } })),
}));

interface Live {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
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
  const bg = cssVar("--color-bg", "#1f1f1f");
  const fg = cssVar("--color-fg", "#e4e5e8");
  const accent = cssVar("--color-accent", "#86a9d4");
  return {
    background: bg,
    foreground: fg,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: light ? "#86a9d433" : "#86a9d455",
    black: light ? "#141824" : "#313131",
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
  const search = new SearchAddon();
  term.loadAddon(search);
  term.attachCustomKeyEventHandler((e) => termKey(id, e));
  term.registerLinkProvider({ provideLinks: (y, cb) => cb(fileLinks(id, term, y)) });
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
    // PowerShell and cmd call themselves by their full path: the short name says the same
    if (s && !s.renamed && t && !/\.exe\b/i.test(t)) useTerminals.getState().patch(id, { title: t.slice(0, 40) });
  });
  l = { term, fit, search, el, opened: false };
  live.set(id, l);
  return l;
}

/** Ctrl+C copies when something is selected, Ctrl+V pastes, Ctrl+F finds. False = the shell does not get the key. */
function termKey(id: string, e: KeyboardEvent): boolean {
  if (e.type !== "keydown" || !e.ctrlKey || e.altKey) return true;
  const k = e.key.toLowerCase();
  if (k === "c" && copySelection(id)) {
    e.preventDefault();
    return false;
  }
  if (k === "v") return false; // the browser pastes into xterm
  if (k === "f" && !e.shiftKey) {
    e.preventDefault();
    useTerminals.setState({ finding: true });
    return false;
  }
  // handled by the window: Ctrl+`, Ctrl+Shift+`, Ctrl+Shift+5
  return !(e.code === "Backquote" || (e.shiftKey && e.code === "Digit5"));
}

export function copySelection(id: string): boolean {
  const term = live.get(id)?.term;
  const text = term?.getSelection();
  if (!term || !text) return false;
  void navigator.clipboard.writeText(text).catch(() => undefined);
  term.clearSelection();
  return true;
}
export async function pasteInto(id: string) {
  const text = await navigator.clipboard.readText().catch(() => "");
  if (text) live.get(id)?.term.paste(text);
  focusSession(id);
}

const FIND = { decorations: { matchBackground: "#7a5b1e", activeMatchBackground: "#c98a1b", matchOverviewRuler: "#c98a1b", activeMatchColorOverviewRuler: "#c98a1b" } };
export function findInSession(id: string, text: string, dir: 1 | -1): boolean {
  const s = live.get(id)?.search;
  if (!s) return false;
  if (!text) {
    s.clearDecorations();
    return false;
  }
  return dir === 1 ? s.findNext(text, FIND) : s.findPrevious(text, FIND);
}

/** "src/app.ts:12:5" in the output opens that file */
function fileLinks(id: string, term: Terminal, y: number) {
  const line = term.buffer.active.getLine(y - 1)?.translateToString(true);
  if (!line) return undefined;
  const out = [];
  for (const m of line.matchAll(/((?:[A-Za-z]:)?[\w.@/\\-]*[\w-]\.[A-Za-z]\w{0,7})(?::(\d+)|\((\d+),\d+\))(?::\d+)?/g)) {
    const s = useTerminals.getState().sessions.find((x) => x.id === id);
    const root = s && dataStore.get().projects.find((p) => p.id === s.projectId)?.rootPath.replace(/\\/g, "/").toLowerCase();
    let path = m[1]!.replace(/\\/g, "/");
    if (!root || m[0].startsWith("//") || line[m.index - 1] === "/") continue;
    if (/^[a-z]:|^\//i.test(path)) {
      if (!path.toLowerCase().startsWith(root + "/")) continue;
      path = path.slice(root.length + 1);
    }
    out.push({ text: m[0], range: { start: { x: m.index + 1, y }, end: { x: m.index + m[0].length, y } }, activate: () => useApp.getState().openFile(path, { line: Number(m[2] ?? m[3]) }) });
  }
  return out;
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
    const { termId, shell } = await rpc("term.create", { projectId: s.projectId, cols, rows, shell: s.shellId, cwd: s.cwd });
    if (!useTerminals.getState().sessions.some((x) => x.id === id)) {
      // closed while starting
      rpc("term.kill", { termId }).catch(() => {});
      return;
    }
    byTermId.set(termId, id);
    useTerminals.getState().patch(id, { termId, shell, status: "running", ...(!s.renamed && { title: shell }) });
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

export function createSession(projectId: ID, opts: { shell?: string; cwd?: string; group?: string } = {}): string {
  const id = `t${Date.now().toString(36)}${counter++}`;
  useTerminals.getState().add({ id, projectId, title: "terminal", group: opts.group ?? id, shellId: opts.shell, shell: "", cwd: opts.cwd, termId: null, status: "starting", exitCode: null });
  ensureLive(id);
  // spawn after the first attach had a chance to size the terminal
  setTimeout(() => void spawn(id), 30);
  return id;
}

/** Show the terminals of a project that are already running on the server, e.g. after the page was reloaded. */
export async function adoptSessions(projectId: ID) {
  const list = await rpc("term.list", { projectId }).catch(() => []);
  for (const t of list) {
    if (byTermId.has(t.termId)) continue;
    const id = `t${t.termId}`;
    early.delete(t.termId); // part of t.data
    byTermId.set(t.termId, id);
    useTerminals.getState().add({ id, projectId, title: t.shell, group: id, shell: t.shell, termId: t.termId, status: "running", exitCode: null });
    ensureLive(id).term.write(t.data);
  }
}

/** Type a command into the active terminal, opening one if needed. `text` gets the name of the shell, to quote for it. */
export function runInTerminal(projectId: ID, text: (shell: string) => string) {
  useApp.getState().openPanel("terminal");
  const find = () => {
    const st = useTerminals.getState();
    const mine = st.sessions.filter((s) => s.projectId === projectId && (s.status === "running" || s.status === "starting"));
    return mine.find((s) => s.id === st.active[projectId]) ?? mine[0];
  };
  const id = find()?.id ?? createSession(projectId);
  useTerminals.getState().setActive(projectId, id);
  const until = Date.now() + 15_000;
  const send = () => {
    const s = useTerminals.getState().sessions.find((x) => x.id === id);
    if (s?.termId && s.status === "running") {
      void rpc("term.input", { termId: s.termId, data: text(s.shell) + "\r" }).catch(() => undefined);
      focusSession(id);
    } else if (s?.status === "starting" && Date.now() < until) setTimeout(send, 100);
  };
  send();
}

const RUN: Record<string, string> = { js: "node", mjs: "node", cjs: "node", ts: "node", mts: "node", py: "python", sh: "bash", rb: "ruby", php: "php", go: "go run", lua: "lua", pl: "perl", dart: "dart", java: "java", ps1: "", bat: "", cmd: "" };

/** Run a file of the project with the usual program for it; false when there is none. */
export function runFile(projectId: ID, path: string): boolean {
  const program = RUN[path.split(".").pop()!.toLowerCase()];
  const root = dataStore.get().projects.find((p) => p.id === projectId)?.rootPath;
  if (program === undefined || !root) return false;
  // absolute, because the shell may have moved to another folder
  const file = `${root.replace(/[\\/]+$/, "")}/${path}`;
  runInTerminal(projectId, (shell) => {
    if (/^(powershell|pwsh)$/i.test(shell)) return `${program || "&"} '${file.replace(/['‘’‚‛]/g, "$&$&")}'`;
    if (/^cmd$/i.test(shell)) return `${program} "${file.replace(/\//g, "\\")}"`.trim();
    const quoted = `'${file.replace(/'/g, "'\\''")}'`;
    if (/\.ps1$/i.test(path)) return `powershell -File ${quoted}`;
    return `${program || "cmd //c"} ${quoted}`;
  });
  return true;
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
  if (!live.size) return;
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
    // once per frame: every colour read restyles the page when an attribute has just changed
    let frame = 0;
    const later = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        refreshThemes();
      });
    };
    new MutationObserver(later).observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
  }
}
