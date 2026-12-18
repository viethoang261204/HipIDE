/**
 * Per-project file watcher (chokidar) → debounced "fs.changed" / "git.changed" events.
 */
import path from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type { Stats } from "node:fs";
import type { IgnoreRules } from "./ignore-rules.ts";

const DEBOUNCE_MS = 150;
const ALWAYS_SKIP_DIRS = new Set(["node_modules", "dist"]);
const GIT_WATCHED = new Set([".git", ".git/HEAD", ".git/index", ".git/refs", ".git/MERGE_HEAD"]);

export interface WatchSink {
  onBatch(paths: string[], gitChanged: boolean, structural: boolean): void;
}

export class ProjectWatcher {
  private watcher: FSWatcher | null = null;
  private pending = new Set<string>();
  private gitDirty = false;
  private structural = false;
  private timer: NodeJS.Timeout | null = null;
  closed = false;

  constructor(
    private root: string,
    private rules: IgnoreRules,
    private sink: WatchSink,
    private log: { warn(msg: string, ...rest: unknown[]): void },
  ) {}

  start(): void {
    if (this.watcher || this.closed) return;
    const root = this.root;
    const ignored = (p: string, stats?: Stats): boolean => {
      const rel = path.relative(root, p).split(path.sep).join("/");
      if (!rel || rel.startsWith("..")) return false;
      const segs = rel.split("/");
      if (segs[0] === ".git") {
        if (GIT_WATCHED.has(rel)) return false;
        if (rel.startsWith(".git/refs/heads") || rel === ".git/refs/heads") return false;
        return true;
      }
      if (segs.some((s) => ALWAYS_SKIP_DIRS.has(s) || s === ".git")) return true;
      const isDir = stats ? stats.isDirectory() : false;
      // stats unknown: only test as file (directory-only patterns are re-checked once stats arrive)
      return this.rules.isIgnored(rel, isDir);
    };
    try {
      this.watcher = watch(root, {
        ignoreInitial: true,
        ignored,
        persistent: true,
        followSymlinks: false,
        ignorePermissionErrors: true,
        atomic: true,
        awaitWriteFinish: false,
      });
      this.watcher.on("all", (event: string, p: string) => {
        const rel = path.relative(root, p).split(path.sep).join("/");
        if (!rel || rel.startsWith("..")) return;
        this.record(rel, event === "add" || event === "unlink" || event === "addDir" || event === "unlinkDir");
      });
      this.watcher.on("error", (err: unknown) => this.log.warn(`[workspace] watcher error in ${root}`, err));
    } catch (e) {
      this.log.warn(`[workspace] failed to watch ${root}`, e);
      this.watcher = null;
    }
  }

  /** Record a change (also used for changes we make ourselves so the UI updates immediately). */
  record(rel: string, structural: boolean): void {
    if (this.closed) return;
    if (rel === ".git" || rel.startsWith(".git/")) {
      this.gitDirty = true;
    } else {
      this.pending.add(rel);
      this.gitDirty = true; // working-tree changes alter git status too
      if (structural) this.structural = true;
      if (rel === ".gitignore" || rel.endsWith("/.gitignore")) this.rules.invalidate();
    }
    if (!this.timer) this.timer = setTimeout(() => this.flush(), DEBOUNCE_MS);
  }

  private flush(): void {
    this.timer = null;
    const paths = [...this.pending];
    const git = this.gitDirty;
    const structural = this.structural;
    this.pending.clear();
    this.gitDirty = false;
    this.structural = false;
    if (!paths.length && !git) return;
    try {
      this.sink.onBatch(paths, git, structural);
    } catch (e) {
      this.log.warn("[workspace] watch sink failed", e);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const w = this.watcher;
    this.watcher = null;
    if (w) await w.close().catch(() => undefined);
  }
}
