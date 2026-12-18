import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import ignoreFactory from "ignore";
import type { ToolContext, ToolResult } from "../types.ts";

export const MAX_OUTPUT_CHARS = 30_000;

/** directories that are never walked / listed */
export const ALWAYS_SKIP = new Set([".git", "node_modules", ".hg", ".svn"]);

export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** absolute path -> project-relative posix path ("." for root) */
export function relOf(root: string, abs: string): string {
  const r = toPosix(path.relative(root, abs));
  return r === "" ? "." : r;
}

/** Resolve a user/model supplied path safely inside the project. */
export function resolvePath(tctx: ToolContext, p: unknown): { abs: string; rel: string } {
  let raw = typeof p === "string" ? p.trim() : "";
  if (raw === "") raw = ".";
  // Accept absolute paths that already point inside the project root.
  if (path.isAbsolute(raw)) {
    const rel = path.relative(tctx.projectRoot, raw);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) raw = rel === "" ? "." : rel;
  }
  const abs = tctx.app.workspace.resolve(tctx.projectId, toPosix(raw));
  return { abs, rel: relOf(tctx.projectRoot, abs) };
}

export function ok(content: string, extra?: Partial<ToolResult>): ToolResult {
  return { content, ...extra };
}

export function fail(content: string): ToolResult {
  return { content, isError: true };
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** keep head + tail of a long string */
export function truncateMiddle(s: string, max = MAX_OUTPUT_CHARS): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n\n... [${omitted} characters truncated] ...\n\n${s.slice(s.length - tail)}`;
}

/** keep the head of a long string */
export function truncateHead(s: string, max = MAX_OUTPUT_CHARS, note = "output truncated"): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n\n... [${note}: ${s.length - max} more characters]`;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  if (n === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const c = buf[i];
    if (c === 0) return true;
    if (c < 7 || (c > 13 && c < 32 && c !== 27)) suspicious++;
  }
  return suspicious / n > 0.3;
}

export async function statOrNull(abs: string): Promise<fs.Stats | null> {
  try {
    return await fsp.stat(abs);
  } catch {
    return null;
  }
}

export function emitFsChanged(tctx: ToolContext, paths: string[]): void {
  try {
    tctx.app.bus.emit("fs.changed", { projectId: tctx.projectId, paths });
    tctx.app.bus.emit("git.changed", { projectId: tctx.projectId });
  } catch (e) {
    tctx.app.log.warn("tools: failed to emit fs.changed", e);
  }
}

/**
 * Hierarchical .gitignore matcher. Loads `.gitignore` files lazily per directory
 * (root + nested) and tests paths relative to each one, like git does.
 */
export class IgnoreChecker {
  private cache = new Map<string, ReturnType<typeof ignoreFactory> | null>();
  constructor(private root: string) {}

  private load(dir: string): ReturnType<typeof ignoreFactory> | null {
    if (this.cache.has(dir)) return this.cache.get(dir)!;
    let ig: ReturnType<typeof ignoreFactory> | null = null;
    try {
      const txt = fs.readFileSync(path.join(dir, ".gitignore"), "utf8");
      ig = ignoreFactory().add(txt);
    } catch {
      ig = null;
    }
    this.cache.set(dir, ig);
    return ig;
  }

  /** abs: absolute path inside root */
  ignored(abs: string, isDir: boolean): boolean {
    const base = path.basename(abs);
    if (isDir && ALWAYS_SKIP.has(base)) return true;
    const relToRoot = path.relative(this.root, abs);
    if (relToRoot === "" || relToRoot.startsWith("..")) return false;
    // walk ancestors from root to the parent dir of abs
    const segs = relToRoot.split(path.sep);
    let dir = this.root;
    for (let i = 0; i < segs.length; i++) {
      const ig = this.load(dir);
      if (ig) {
        let rel = toPosix(segs.slice(i).join("/"));
        if (isDir) rel += "/";
        try {
          if (ig.ignores(rel)) return true;
        } catch {
          /* invalid path for ignore – treat as not ignored */
        }
      }
      // any ancestor segment hard-skipped?
      if (i < segs.length - 1 && ALWAYS_SKIP.has(segs[i])) return true;
      dir = path.join(dir, segs[i]);
    }
    return false;
  }
}

/** Find a few similarly named entries for "file not found" hints. */
export async function similarNames(abs: string, root: string): Promise<string[]> {
  const dir = path.dirname(abs);
  const want = path.basename(abs).toLowerCase();
  const stem = want.replace(/\.[^.]+$/, "");
  try {
    const entries = await fsp.readdir(dir);
    return entries
      .filter((e) => {
        const l = e.toLowerCase();
        return l.includes(stem) || stem.includes(l.replace(/\.[^.]+$/, "")) || l.replace(/\.[^.]+$/, "") === stem;
      })
      .slice(0, 5)
      .map((e) => relOf(root, path.join(dir, e)));
  } catch {
    return [];
  }
}

export async function notFound(tctx: ToolContext, abs: string, rel: string): Promise<ToolResult> {
  const sims = await similarNames(abs, tctx.projectRoot);
  let msg = `File not found: ${rel}`;
  if (sims.length) msg += `\nDid you mean: ${sims.join(", ")}`;
  else msg += `\nUse glob or list_dir to locate the file.`;
  return fail(msg);
}

export function str(v: unknown, name: string): string {
  if (typeof v !== "string") throw new Error(`"${name}" must be a string`);
  return v;
}

export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
