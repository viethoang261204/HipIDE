/**
 * Workspace service: files, search, watching, git, terminals and command execution.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { FileContent, FileNode, GitCommit, GitStatus, ID, SearchHit, TimelineEntry } from "@hipide/shared";
import type { AppContext, WorkspaceService } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import { IgnoreRules } from "./ignore-rules.ts";
import {
  copyEntry,
  createEntry,
  deleteEntry,
  fuzzyFind,
  listAllFiles,
  readFileContent,
  readTree,
  renameEntry,
  searchText,
  writeFileContent,
  type SearchOptions,
} from "./files.ts";
import { GitOps } from "./git.ts";
import { ProjectWatcher } from "./watcher.ts";
import { TerminalManager } from "./terminals.ts";
import { runCommand, shellInfo, terminalShells, type ExecResult } from "./exec.ts";
import { LocalHistory } from "./history.ts";
import { resolveInside, toPosixRel } from "./paths.ts";

export { shellInfo } from "./exec.ts";
export type { ShellInfo } from "./exec.ts";

/** Extended service (superset of the frozen WorkspaceService) – other modules may use the extras. */
export interface WorkspaceServiceImpl extends WorkspaceService {
  tree(projectId: ID, relPath?: string, depth?: number): Promise<FileNode[]>;
  read(projectId: ID, relPath: string): Promise<FileContent>;
  search(projectId: ID, opts: SearchOptions): Promise<SearchHit[]>;
  findFiles(projectId: ID, query: string, limit?: number): Promise<string[]>;
  listFiles(projectId: ID): Promise<string[]>;
  gitStatus(projectId: ID): Promise<GitStatus>;
  gitLog(projectId: ID, limit?: number): Promise<GitCommit[]>;
  shellInfo: typeof shellInfo;
  /** tell watchers/UI that paths changed (e.g. after a tool wrote a file) */
  notifyChanged(projectId: ID, paths: string[]): void;
}

interface ProjectState {
  root: string;
  rules: IgnoreRules;
  git: GitOps;
  watcher: ProjectWatcher | null;
  files: string[] | null;
  filesPromise: Promise<string[]> | null;
}

const MAX_READ_TEXT = 5 * 1024 * 1024;

export function createWorkspaceService(ctx: AppContext): WorkspaceServiceImpl {
  const states = new Map<ID, ProjectState>();
  const terminals = new TerminalManager(ctx.bus, ctx.log);
  const history = new LocalHistory(path.join(ctx.config.dataDir, "history"));

  /** write a file and keep the old and the new text in the local history */
  async function write(projectId: ID, relPath: string, content: string, kind: "save" | "agent"): Promise<number> {
    const root = rootOf(projectId);
    const abs = resolveInside(root, relPath);
    const st = await fsp.stat(abs).catch(() => null);
    const before = st?.isFile() && st.size <= MAX_READ_TEXT ? await fsp.readFile(abs, "utf8").catch(() => null) : null;
    const mtime = await writeFileContent(root, relPath, content);
    try {
      if (!before?.includes("\0")) history.record(projectId, toPosixRel(path.relative(path.resolve(root), abs)), before, st?.mtimeMs ?? mtime, content, kind);
    } catch (e) {
      ctx.log.warn("[workspace] local history failed", e); // the file itself is saved
    }
    notifyChanged(projectId, [relPath], !st);
    return mtime;
  }

  function rootOf(projectId: ID): string {
    const p = ctx.repos.projects.get(projectId);
    if (!p) throw new RpcError("project_not_found", `Unknown project: ${projectId}`);
    return p.rootPath;
  }

  function state(projectId: ID): ProjectState {
    const root = rootOf(projectId);
    let s = states.get(projectId);
    if (s && s.root !== root) {
      void s.watcher?.close();
      s = undefined;
    }
    if (!s) {
      const rules = new IgnoreRules(root);
      s = { root, rules, git: new GitOps(root), watcher: null, files: null, filesPromise: null };
      states.set(projectId, s);
    }
    return s;
  }

  function ensureWatcher(projectId: ID): ProjectState {
    const s = state(projectId);
    if (!s.watcher) {
      if (!fs.existsSync(s.root)) return s;
      const st = s;
      st.watcher = new ProjectWatcher(
        st.root,
        st.rules,
        {
          onBatch: (paths, gitChanged, structural) => {
            if (structural || paths.some((p) => p.endsWith(".gitignore"))) {
              st.files = null;
              st.filesPromise = null;
            }
            if (paths.length) ctx.bus.emit("fs.changed", { projectId, paths });
            if (gitChanged) ctx.bus.emit("git.changed", { projectId });
          },
        },
        ctx.log,
      );
      st.watcher.start();
    }
    return s;
  }

  function notifyChanged(projectId: ID, paths: string[], structural = true): void {
    const s = ensureWatcher(projectId);
    if (structural) {
      s.files = null;
      s.filesPromise = null;
    }
    if (s.watcher) for (const p of paths) s.watcher.record(toPosixRel(p), structural);
    else if (paths.length) ctx.bus.emit("fs.changed", { projectId, paths: paths.map(toPosixRel) });
  }

  async function listFiles(projectId: ID): Promise<string[]> {
    const s = ensureWatcher(projectId);
    if (s.files) return s.files;
    if (!s.filesPromise) {
      const p = listAllFiles(s.root, s.rules).then((files) => {
        if (s.filesPromise === p) s.files = files;
        return files;
      });
      s.filesPromise = p;
      p.catch(() => {
        if (s.filesPromise === p) s.filesPromise = null;
      });
    }
    return s.filesPromise;
  }

  ctx.bus.on("project.removed", ({ id }) => {
    const s = states.get(id);
    states.delete(id);
    terminals.killProject(id);
    history.forget(id);
    void s?.watcher?.close();
  });

  const svc: WorkspaceServiceImpl = {
    rootOf,
    resolve(projectId, relPath) {
      return resolveInside(rootOf(projectId), relPath);
    },
    async readText(projectId, relPath) {
      const abs = resolveInside(rootOf(projectId), relPath);
      let st: fs.Stats;
      try {
        st = await fsp.stat(abs);
      } catch {
        throw new RpcError("not_found", `File not found: ${toPosixRel(relPath)}`);
      }
      if (st.isDirectory()) throw new RpcError("is_directory", `Is a directory: ${toPosixRel(relPath)}`);
      if (st.size > MAX_READ_TEXT) throw new RpcError("file_too_large", `File is too large (${st.size} bytes): ${toPosixRel(relPath)}`);
      return fsp.readFile(abs, "utf8");
    },
    async writeText(projectId, relPath, content) {
      await write(projectId, relPath, content, "agent");
    },
    async diff(projectId, relPath) {
      try {
        return await state(projectId).git.diffVsHead(relPath);
      } catch (e) {
        if (e instanceof RpcError) throw e;
        ctx.log.warn("[workspace] diff failed", e);
        return "";
      }
    },
    async exec(projectId, command, opts): Promise<ExecResult> {
      const root = rootOf(projectId);
      const cwd = opts?.cwd ? resolveInside(root, opts.cwd) : root;
      if (!fs.existsSync(cwd)) throw new RpcError("not_found", `Working directory does not exist: ${opts?.cwd ?? root}`);
      const res = await runCommand(command, { cwd, timeoutMs: opts?.timeoutMs, signal: opts?.signal, onData: opts?.onData });
      // commands may have changed files; the watcher picks that up, but refresh the file cache eagerly
      const s = states.get(projectId);
      if (s) {
        s.files = null;
        s.filesPromise = null;
      }
      return res;
    },
    tree(projectId, relPath, depth) {
      const s = ensureWatcher(projectId);
      return readTree(s.root, s.rules, relPath, depth ?? 1);
    },
    read(projectId, relPath) {
      return readFileContent(rootOf(projectId), relPath);
    },
    search(projectId, opts) {
      const s = ensureWatcher(projectId);
      return searchText(s.root, s.rules, () => listFiles(projectId), opts);
    },
    async findFiles(projectId, query, limit) {
      return fuzzyFind(await listFiles(projectId), query ?? "", Math.max(1, Math.min(limit ?? 50, 500)));
    },
    listFiles,
    gitStatus(projectId) {
      return ensureWatcher(projectId).git.status();
    },
    gitLog(projectId, limit) {
      return ensureWatcher(projectId).git.log(limit);
    },
    shellInfo,
    notifyChanged: (projectId, paths) => notifyChanged(projectId, paths, true),
  };

  // expose terminals to the RPC layer without widening the public type
  (svc as any)[TERMS] = terminals;
  (svc as any)[NOTIFY] = notifyChanged;
  (svc as any)[WRITE] = write;
  (svc as any)[HISTORY] = history;
  (svc as any)[ENSURE] = ensureWatcher;
  return svc;
}

const TERMS = Symbol.for("hipide.workspace.terminals");
const NOTIFY = Symbol.for("hipide.workspace.notify");
const WRITE = Symbol.for("hipide.workspace.write");
const HISTORY = Symbol.for("hipide.workspace.history");
const ENSURE = Symbol.for("hipide.workspace.ensure");

export function registerWorkspaceRpc(ctx: AppContext): void {
  const ws = ctx.workspace as WorkspaceServiceImpl;
  const terminals = (ws as any)[TERMS] as TerminalManager;
  const notify = (ws as any)[NOTIFY] as (projectId: ID, paths: string[], structural?: boolean) => void;
  const write = (ws as any)[WRITE] as (projectId: ID, relPath: string, content: string, kind: "save" | "agent") => Promise<number>;
  const history = (ws as any)[HISTORY] as LocalHistory;
  const ensure = (ws as any)[ENSURE] as (projectId: ID) => ProjectState;
  if (!terminals || !notify || !ensure) throw new Error("registerWorkspaceRpc: ctx.workspace must be created by createWorkspaceService");
  const r = ctx.rpc;
  const git = (projectId: ID) => ensure(projectId).git;
  const gitChanged = (projectId: ID) => ctx.bus.emit("git.changed", { projectId });

  // files
  r.register("fs.tree", (p) => ws.tree(p.projectId, p.path, p.depth));
  r.register("fs.read", (p) => ws.read(p.projectId, p.path));
  r.register("fs.write", async (p) => ({ ok: true as const, mtime: await write(p.projectId, p.path, p.content ?? "", "save") }));
  r.register("fs.create", async (p) => {
    await createEntry(ws.rootOf(p.projectId), p.path, p.type === "dir" ? "dir" : "file");
    notify(p.projectId, [p.path], true);
    return { ok: true as const };
  });
  r.register("fs.rename", async (p) => {
    await renameEntry(ws.rootOf(p.projectId), p.from, p.to);
    history.rename(p.projectId, toPosixRel(p.from), toPosixRel(p.to));
    notify(p.projectId, [p.from, p.to], true);
    return { ok: true as const };
  });
  r.register("fs.copy", async (p) => {
    const to = await copyEntry(ws.rootOf(p.projectId), p.from, p.to);
    notify(p.projectId, [to], true);
    return { path: to };
  });
  r.register("fs.reveal", (p) => {
    const abs = resolveInside(ws.rootOf(p.projectId), p.path);
    if (!fs.existsSync(abs)) throw new RpcError("not_found", `Not found: ${p.path}`);
    const win = process.platform === "win32";
    const child = win
      ? spawn("explorer.exe", [`/select,"${abs}"`], { windowsVerbatimArguments: true, detached: true, stdio: "ignore" })
      : process.platform === "darwin"
        ? spawn("open", ["-R", abs], { detached: true, stdio: "ignore" })
        : spawn("xdg-open", [path.dirname(abs)], { detached: true, stdio: "ignore" });
    child.on("error", (e) => ctx.log.warn("[workspace] reveal failed", e));
    child.unref();
    return { ok: true as const };
  });

  // timeline: commits and saves of one file, newest first
  r.register("timeline.list", async (p) => {
    const rel = toPosixRel(p.path);
    resolveInside(ws.rootOf(p.projectId), rel);
    const commits = (await git(p.projectId).fileLog(rel)).map((c): TimelineEntry => ({ id: `git:${c.hash}`, source: "git", time: Date.parse(c.date), label: c.message, author: c.author }));
    const saves = history.list(p.projectId, rel).map((v): TimelineEntry => ({ id: v.id, source: v.kind, time: v.time }));
    return [...saves, ...commits].sort((a, b) => b.time - a.time);
  });
  r.register("timeline.read", async (p) => {
    const rel = toPosixRel(p.path);
    resolveInside(ws.rootOf(p.projectId), rel);
    const gone = () => new RpcError("not_found", "This version is no longer available");
    if (p.id.startsWith("git:")) {
      const log = await git(p.projectId).fileLog(rel);
      const i = log.findIndex((c) => c.hash === p.id.slice(4));
      if (i < 0) throw gone();
      const at = (c?: (typeof log)[number]) => (c ? git(p.projectId).show(c.hash, c.path) : null);
      return { after: await at(log[i]), before: await at(log[i + 1]) };
    }
    const list = history.list(p.projectId, rel);
    const i = list.findIndex((v) => v.id === p.id);
    const after = i < 0 ? null : history.read(p.projectId, p.id);
    if (after === null) throw gone();
    return { after, before: list[i + 1] ? history.read(p.projectId, list[i + 1]!.id) : null };
  });
  r.register("fs.delete", async (p) => {
    await deleteEntry(ws.rootOf(p.projectId), p.path);
    notify(p.projectId, [p.path], true);
    return { ok: true as const };
  });
  r.register("fs.search", (p) => {
    const extra = p as typeof p & { caseSensitive?: boolean; wholeWord?: boolean };
    return ws.search(p.projectId, {
      query: p.query,
      regex: p.regex,
      glob: p.glob,
      limit: p.limit,
      caseSensitive: extra.caseSensitive,
      wholeWord: extra.wholeWord,
    });
  });
  r.register("fs.findFiles", (p) => ws.findFiles(p.projectId, p.query, p.limit));

  // git
  r.register("git.status", (p) => git(p.projectId).status());
  r.register("git.diff", async (p) => ({ patch: await git(p.projectId).diff({ path: p.path, staged: p.staged }) }));
  r.register("git.fileAtHead", async (p) => ({ content: await git(p.projectId).fileAtHead(p.path) }));
  r.register("git.stage", async (p) => {
    await git(p.projectId).stage(p.paths ?? []);
    gitChanged(p.projectId);
    return { ok: true as const };
  });
  r.register("git.unstage", async (p) => {
    await git(p.projectId).unstage(p.paths ?? []);
    gitChanged(p.projectId);
    return { ok: true as const };
  });
  r.register("git.discard", async (p) => {
    await git(p.projectId).discard(p.paths ?? []);
    notify(p.projectId, p.paths ?? [], true);
    gitChanged(p.projectId);
    return { ok: true as const };
  });
  r.register("git.commit", async (p) => {
    const hash = await git(p.projectId).commit(p.message);
    gitChanged(p.projectId);
    return { hash };
  });
  r.register("git.log", (p) => git(p.projectId).log(p.limit ?? 50));
  r.register("git.blame", (p) => git(p.projectId).blame(p.path));
  r.register("git.init", async (p) => {
    await git(p.projectId).init();
    gitChanged(p.projectId);
    return { ok: true as const };
  });

  // terminals
  r.register("term.create", (p) => {
    const root = ws.rootOf(p.projectId);
    if (!fs.existsSync(root)) throw new RpcError("not_found", `Project folder does not exist: ${root}`);
    let cwd = resolveInside(root, p.cwd);
    if (!fs.existsSync(cwd)) cwd = root;
    else if (!fs.statSync(cwd).isDirectory()) cwd = path.dirname(cwd);
    return terminals.create(p.projectId, cwd, p.cols, p.rows, p.shell);
  });
  r.register("term.list", (p) => terminals.list(p.projectId));
  r.register("term.shells", () => terminalShells());
  r.register("term.input", (p) => {
    terminals.input(p.termId, p.data);
    return { ok: true as const };
  });
  r.register("term.resize", (p) => {
    terminals.resize(p.termId, p.cols, p.rows);
    return { ok: true as const };
  });
  r.register("term.kill", (p) => {
    terminals.kill(p.termId);
    return { ok: true as const };
  });
}
