/**
 * Git operations via simple-git. All API paths are posix-relative to the PROJECT root
 * (which may be a sub-directory of the repository).
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import type { GitBlame, GitCommit, GitStatus } from "@hipide/shared";
import { RpcError } from "../core/context.ts";
import { isBinary } from "./files.ts";
import { resolveInside, toPosixRel } from "./paths.ts";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_UNTRACKED_DIFF_FILES = 200;
const MAX_UNTRACKED_DIFF_BYTES = 512 * 1024;

export class GitOps {
  constructor(private root: string) {}

  private git(): SimpleGit {
    return simpleGit({
      baseDir: this.root,
      maxConcurrentProcesses: 4,
      trimmed: false,
      config: ["core.quotepath=false", "color.ui=false"],
      allowEnvironment: ["GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "LC_ALL"],
    }).env(gitEnv());
  }

  async isRepo(): Promise<boolean> {
    try {
      return await this.git().checkIsRepo();
    } catch {
      return false;
    }
  }

  private async requireRepo(): Promise<SimpleGit> {
    if (!(await this.isRepo())) throw new RpcError("not_a_repo", "This project is not a git repository (use git.init)");
    return this.git();
  }

  /** "sub/dir/" when the project root is inside a bigger repo, else "". */
  private async prefix(g: SimpleGit): Promise<string> {
    try {
      const p = toPosixRel((await g.raw(["rev-parse", "--show-prefix"])).trim());
      return p ? p + "/" : "";
    } catch {
      return "";
    }
  }

  private async hasHead(g: SimpleGit): Promise<boolean> {
    try {
      await g.raw(["rev-parse", "--verify", "--quiet", "HEAD"]);
      return true;
    } catch {
      return false;
    }
  }

  private pathspecs(paths: string[]): string[] {
    const out: string[] = [];
    for (const p of paths) {
      const rel = toPosixRel(p);
      resolveInside(this.root, rel); // validates
      out.push(rel || ".");
    }
    return out;
  }

  async status(): Promise<GitStatus> {
    if (!(await this.isRepo())) return { isRepo: false, branch: null, ahead: 0, behind: 0, files: [] };
    const g = this.git();
    const pre = await this.prefix(g);
    const st = await g.status(["--untracked-files=all"]);
    const files = st.files
      .map((f) => ({ path: f.path.replace(/\/$/, ""), index: f.index, workingDir: f.working_dir }))
      .filter((f) => !pre || f.path.startsWith(pre))
      .map((f) => ({ ...f, path: pre ? f.path.slice(pre.length) : f.path }));
    let branch = st.current ?? null;
    if (st.detached) {
      try {
        branch = `(${(await g.raw(["rev-parse", "--short", "HEAD"])).trim()})`;
      } catch {
        /* keep */
      }
    }
    return { isRepo: true, branch, ahead: st.ahead ?? 0, behind: st.behind ?? 0, files };
  }

  /** git.diff RPC: working (unstaged + untracked) or staged changes. */
  async diff(opts: { path?: string; staged?: boolean }): Promise<string> {
    if (!(await this.isRepo())) return "";
    const g = this.git();
    const spec = opts.path ? this.pathspecs([opts.path]) : [];
    const args = ["diff", "--no-color", "--no-ext-diff", "--relative"];
    if (opts.staged) args.push("--cached");
    let patch = await g.raw([...args, "--", ...spec]);
    if (!opts.staged) patch = joinPatches(patch, await this.untrackedDiff(g, spec));
    return patch;
  }

  /** Working tree (staged + unstaged + untracked) vs HEAD – used by tools. */
  async diffVsHead(relPath?: string): Promise<string> {
    if (!(await this.isRepo())) return "";
    const g = this.git();
    const spec = relPath ? this.pathspecs([relPath]) : [];
    const base = (await this.hasHead(g)) ? "HEAD" : EMPTY_TREE;
    const patch = await g.raw(["diff", "--no-color", "--no-ext-diff", "--relative", base, "--", ...spec]);
    return joinPatches(patch, await this.untrackedDiff(g, spec));
  }

  private async untrackedDiff(g: SimpleGit, spec: string[]): Promise<string> {
    let list: string[];
    try {
      list = (await g.raw(["ls-files", "--others", "--exclude-standard", "-z", "--", ...spec])).split("\0").filter(Boolean);
    } catch {
      return "";
    }
    const parts: string[] = [];
    for (const rel of list.slice(0, MAX_UNTRACKED_DIFF_FILES)) {
      const abs = path.join(this.root, ...rel.split("/"));
      try {
        const st = await fsp.stat(abs);
        if (!st.isFile()) continue;
        const mode = process.platform !== "win32" && st.mode & 0o111 ? "100755" : "100644";
        const headerBase = `diff --git a/${rel} b/${rel}\nnew file mode ${mode}\n`;
        if (st.size > MAX_UNTRACKED_DIFF_BYTES) {
          parts.push(`${headerBase}--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1 @@\n+[file too large to diff: ${st.size} bytes]\n`);
          continue;
        }
        const buf = await fsp.readFile(abs);
        if (isBinary(buf)) {
          parts.push(`${headerBase}Binary files /dev/null and b/${rel} differ\n`);
          continue;
        }
        if (buf.length === 0) {
          parts.push(headerBase);
          continue;
        }
        const text = buf.toString("utf8");
        const endsNl = text.endsWith("\n");
        const lines = (endsNl ? text.slice(0, -1) : text).split("\n");
        let body = `${headerBase}--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n`;
        body += lines.map((l) => `+${l}`).join("\n") + "\n";
        if (!endsNl) body += "\\ No newline at end of file\n";
        parts.push(body);
      } catch {
        /* vanished */
      }
    }
    if (list.length > MAX_UNTRACKED_DIFF_FILES) parts.push(`# … ${list.length - MAX_UNTRACKED_DIFF_FILES} more untracked files not shown\n`);
    return parts.join("");
  }

  async fileAtHead(relPath: string): Promise<string | null> {
    if (!(await this.isRepo())) return null;
    const rel = toPosixRel(relPath);
    resolveInside(this.root, rel);
    try {
      return await this.git().raw(["show", `HEAD:./${rel}`]);
    } catch {
      return null;
    }
  }

  async stage(paths: string[]): Promise<void> {
    const g = await this.requireRepo();
    if (!paths.length) return;
    await g.raw(["add", "-A", "--", ...this.pathspecs(paths)]);
  }

  async unstage(paths: string[]): Promise<void> {
    const g = await this.requireRepo();
    if (!paths.length) return;
    const spec = this.pathspecs(paths);
    if (await this.hasHead(g)) await g.raw(["reset", "-q", "HEAD", "--", ...spec]);
    else await g.raw(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...spec]);
  }

  /** Discard working-tree changes; untracked files are deleted. */
  async discard(paths: string[]): Promise<void> {
    const g = await this.requireRepo();
    if (!paths.length) return;
    const spec = this.pathspecs(paths);
    const untracked = (await g.raw(["ls-files", "--others", "--exclude-standard", "-z", "--", ...spec])).split("\0").filter(Boolean);
    for (const rel of untracked) {
      await fsp.rm(resolveInside(this.root, rel), { recursive: true, force: true });
    }
    // only tracked paths can be checked out from the index
    const tracked = (await g.raw(["ls-files", "-z", "--", ...spec])).split("\0").filter(Boolean);
    for (let i = 0; i < tracked.length; i += 200) {
      await g.raw(["checkout", "--", ...tracked.slice(i, i + 200)]);
    }
  }

  async commit(message: string): Promise<string> {
    const g = await this.requireRepo();
    if (!message?.trim()) throw new RpcError("empty_message", "Commit message is required");
    const staged = (await g.raw(["diff", "--cached", "--name-only"])).trim();
    if (!staged) throw new RpcError("nothing_staged", "Nothing staged to commit – stage some changes first");
    try {
      await g.commit(message);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/user\.(name|email)|Please tell me who you are|identity unknown/i.test(msg)) {
        throw new RpcError("git_identity", "Git user.name / user.email are not configured. Run: git config --global user.name \"Your Name\" && git config --global user.email you@example.com");
      }
      throw new RpcError("git_error", msg.trim());
    }
    return (await g.raw(["rev-parse", "HEAD"])).trim();
  }

  async log(limit = 50): Promise<GitCommit[]> {
    if (!(await this.isRepo())) return [];
    const g = this.git();
    if (!(await this.hasHead(g))) return [];
    const sep = "\x1f";
    const out = await g.raw(["log", `-n${Math.max(1, Math.min(limit, 1000))}`, `--format=%H${sep}%an${sep}%aI${sep}%s%x1e`, "--", "."]);
    return out
      .split("\x1e")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((rec) => {
        const [hash, author, date, ...msg] = rec.split(sep);
        return { hash, author, date, message: msg.join(sep) };
      });
  }

  /** Commits that touched a file, followed through renames. `path` is where it was then, from the repository root. */
  async fileLog(relPath: string, limit = 100): Promise<Array<GitCommit & { path: string }>> {
    if (!(await this.isRepo())) return [];
    const g = this.git();
    if (!(await this.hasHead(g))) return [];
    const [rel] = this.pathspecs([relPath]);
    const out = await g.raw(["log", "--follow", `-n${limit}`, "--name-only", "--format=%x1e%H%x1f%an%x1f%aI%x1f%s", "--", rel!]).catch(() => "");
    return out
      .split("\x1e")
      .filter((s) => s.trim())
      .map((rec) => {
        const [head, ...names] = rec.trim().split("\n");
        const [hash, author, date, ...msg] = head!.split("\x1f");
        return { hash: hash!, author: author!, date: date!, message: msg.join("\x1f"), path: names.filter(Boolean).pop() ?? "" };
      });
  }

  /** A file (path from the repository root) as it was in a commit; null = not there */
  async show(hash: string, repoPath: string): Promise<string | null> {
    if (!/^[0-9a-f]{40,64}$/.test(hash)) return null;
    return this.git()
      .raw(["show", `${hash}:${repoPath}`])
      .catch(() => null);
  }

  /** Who last changed each line of the file on disk; null when git does not track it. */
  async blame(relPath: string): Promise<GitBlame | null> {
    if (!(await this.isRepo())) return null;
    const rel = toPosixRel(relPath);
    resolveInside(this.root, rel);
    let out: string;
    try {
      out = await this.git().raw(["blame", "--porcelain", "--", rel]);
    } catch {
      return null;
    }
    const commits: GitBlame["commits"] = {};
    const lines: GitBlame["lines"] = [];
    let hash = "";
    for (const l of out.split("\n")) {
      if (l.startsWith("\t")) {
        lines.push(/^0+$/.test(hash) ? null : hash);
        continue;
      }
      const head = /^([0-9a-f]{40,64}) \d+ \d+/.exec(l);
      if (head) {
        hash = head[1]!;
        commits[hash] ??= { author: "", time: 0, summary: "" };
      } else if (l.startsWith("author ")) commits[hash]!.author = l.slice(7);
      else if (l.startsWith("author-time ")) commits[hash]!.time = Number(l.slice(12)) * 1000;
      else if (l.startsWith("summary ")) commits[hash]!.summary = l.slice(8);
    }
    return { commits, lines };
  }

  async init(): Promise<void> {
    await this.git().init();
  }
}

let gitEnvCache: Record<string, string> | undefined;
/**
 * Environment for git child processes. Inherited GIT_* variables are dropped: GIT_DIR / GIT_WORK_TREE /
 * GIT_INDEX_FILE would point git at the wrong repository, and simple-git refuses to run at all when
 * GIT_EDITOR / GIT_ASKPASS / GIT_SSH_COMMAND etc. are present (e.g. when HipIDE is started from a git hook
 * or an editor terminal).
 */
function gitEnv(): Record<string, string> {
  if (gitEnvCache) return gitEnvCache;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^GIT_/i.test(k)) continue;
    if (/^(EDITOR|VISUAL|PAGER|SSH_ASKPASS)$/i.test(k)) continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.LC_ALL = "C";
  gitEnvCache = env;
  return env;
}

function joinPatches(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a.endsWith("\n") ? a + b : `${a}\n${b}`;
}
