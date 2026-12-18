/**
 * Workspace service: files, search, watching, git, terminals and command execution.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { FileContent, FileNode, GitCommit, GitStatus, ID, SearchHit } from "@hipide/shared";
import type { AppContext, WorkspaceService } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import { IgnoreRules } from "./ignore-rules.ts";
import {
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
import { runCommand, shellInfo, type ExecResult } from "./exec.ts";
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
      const root = rootOf(projectId);
      const existed = fs.existsSync(resolveInside(root, relPath));
      await writeFileContent(root, relPath, content);
      notifyChanged(projectId, [relPath], !existed);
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
  (svc as any)[ENSURE] = ensureWatcher;
  return svc;
}

const TERMS = Symbol.for("hipide.workspace.terminals");
const NOTIFY = Symbol.for("hipide.workspace.notify");
const ENSURE = Symbol.for("hipide.workspace.ensure");

export function registerWorkspaceRpc(ctx: AppContext): void {
  const ws = ctx.workspace as WorkspaceServiceImpl;
  const terminals = (ws as any)[TERMS] as TerminalManager;
  const notify = (ws as any)[NOTIFY] as (projectId: ID, paths: string[], structural?: boolean) => void;
  const ensure = (ws as any)[ENSURE] as (projectId: ID) => ProjectState;
  if (!terminals || !notify || !ensure) throw new Error("registerWorkspaceRpc: ctx.workspace must be created by createWorkspaceService");
  const r = ctx.rpc;
  const git = (projectId: ID) => ensure(projectId).git;
  const gitChanged = (projectId: ID) => ctx.bus.emit("git.changed", { projectId });

  // files
  r.register("fs.tree", (p) => ws.tree(p.projectId, p.path, p.depth));
  r.register("fs.read", (p) => ws.read(p.projectId, p.path));
  r.register("fs.write", async (p) => {
    const root = ws.rootOf(p.projectId);
    const existed = fs.existsSync(resolveInside(root, p.path));
    const mtime = await writeFileContent(root, p.path, p.content ?? "");
    notify(p.projectId, [p.path], !existed);
    return { ok: true as const, mtime };
  });
  r.register("fs.create", async (p) => {
    await createEntry(ws.rootOf(p.projectId), p.path, p.type === "dir" ? "dir" : "file");
    notify(p.projectId, [p.path], true);
    return { ok: true as const };
  });
  r.register("fs.rename", async (p) => {
    await renameEntry(ws.rootOf(p.projectId), p.from, p.to);
    notify(p.projectId, [p.from, p.to], true);
    return { ok: true as const };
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
  r.register("git.init", async (p) => {
    await git(p.projectId).init();
    gitChanged(p.projectId);
    return { ok: true as const };
  });

  // terminals
  r.register("term.create", (p) => {
    const root = ws.rootOf(p.projectId);
    if (!fs.existsSync(root)) throw new RpcError("not_found", `Project folder does not exist: ${root}`);
    return { termId: terminals.create(p.projectId, root, p.cols, p.rows, p.shell) };
  });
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
