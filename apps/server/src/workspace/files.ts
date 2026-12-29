/**
 * File-system operations: tree, read/write, file listing, fuzzy find and text search.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import type { FileContent, FileNode, SearchHit } from "@hipide/shared";
import { RpcError } from "../core/context.ts";
import { HEAVY_DIRS, IgnoreRules } from "./ignore-rules.ts";
import { guessLanguage } from "./language.ts";
import { relOf, resolveInside, toPosixRel } from "./paths.ts";

export const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LIST_FILES = 60_000;
const MAX_DIR_ENTRIES = 10_000;
const PREVIEW_CHARS = 300;

function collator() {
  return new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
}
const cmp = collator().compare;

async function direntType(abs: string, d: fs.Dirent): Promise<"file" | "dir" | null> {
  if (d.isDirectory()) return "dir";
  if (d.isFile()) return "file";
  if (d.isSymbolicLink()) {
    try {
      const st = await fsp.stat(abs);
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : null;
    } catch {
      return null; // broken link
    }
  }
  return null;
}

// ───────────────────────── tree ─────────────────────────

export async function readTree(root: string, rules: IgnoreRules, relPath: string | undefined, depth: number): Promise<FileNode[]> {
  const rel = toPosixRel(relPath);
  const abs = resolveInside(root, rel);
  let st: fs.Stats;
  try {
    st = await fsp.stat(abs);
  } catch {
    throw new RpcError("not_found", `Directory not found: ${rel || "."}`);
  }
  if (!st.isDirectory()) throw new RpcError("not_a_directory", `Not a directory: ${rel}`);
  // ignored files are listed too (greyed out by the explorer), one level at a time
  const inside = !!rel && (rel.split("/").some((s) => HEAVY_DIRS.has(s)) || rules.isIgnoredDeep(rel, true));
  return listDir(root, rules, rel, Math.max(1, Math.min(depth || 1, 20)), inside);
}

async function listDir(root: string, rules: IgnoreRules, rel: string, depth: number, insideIgnored: boolean): Promise<FileNode[]> {
  const abs = rel ? path.join(root, ...rel.split("/")) : root;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.length > MAX_DIR_ENTRIES) entries = entries.slice(0, MAX_DIR_ENTRIES);
  const nodes: FileNode[] = [];
  await Promise.all(
    entries.map(async (d) => {
      const childAbs = path.join(abs, d.name);
      const type = await direntType(childAbs, d);
      if (!type) return;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.name === ".git") return;
      const ignored = insideIgnored || rules.matches(childRel, type === "dir");
      const node: FileNode = { path: childRel, name: d.name, type, ...(ignored && { ignored }) };
      if (type === "file") {
        try {
          node.size = (await fsp.stat(childAbs)).size;
        } catch {
          /* ignore */
        }
      } else if (depth > 1 && !ignored && !HEAVY_DIRS.has(d.name)) {
        node.children = await listDir(root, rules, childRel, depth - 1, false);
      }
      nodes.push(node);
    }),
  );
  nodes.sort((a, b) => (a.type !== b.type ? (a.type === "dir" ? -1 : 1) : cmp(a.name, b.name)));
  return nodes;
}

// ───────────────────────── read / write ─────────────────────────

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, Math.min(buf.length, 64 * 1024)));
    return false;
  } catch (e) {
    // a multi-byte char cut at the 64k boundary is not binary
    if (buf.length > 64 * 1024) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, 64 * 1024 - 4));
        return false;
      } catch {
        return true;
      }
    }
    return true;
  }
}

/** text that is not UTF-8: Windows PowerShell writes UTF-16 (`>`) and the system code page (Add-Content). Saving turns it into UTF-8. */
function decodeLegacy(buf: Buffer): string | null {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf);
  // control characters do not occur in text, but do in any compressed or compiled file
  if (buf.some((b) => b < 9 || (b > 13 && b < 32 && b !== 27))) return null;
  return new TextDecoder("windows-1252").decode(buf);
}

export async function readFileContent(root: string, relPath: string): Promise<FileContent> {
  const rel = toPosixRel(relPath);
  const abs = resolveInside(root, rel);
  let st: fs.Stats;
  try {
    st = await fsp.stat(abs);
  } catch {
    throw new RpcError("not_found", `File not found: ${rel}`);
  }
  if (st.isDirectory()) throw new RpcError("is_directory", `Is a directory: ${rel}`);
  if (st.size > MAX_READ_BYTES) {
    throw new RpcError("file_too_large", `File is too large to open (${(st.size / 1024 / 1024).toFixed(1)} MB > 5 MB): ${rel}`);
  }
  const buf = await fsp.readFile(abs);
  const legacy = isBinary(buf) ? decodeLegacy(buf) : undefined;
  const binary = legacy === null;
  return {
    path: rel,
    content: binary ? buf.toString("base64") : (legacy ?? new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf)),
    encoding: binary ? "base64" : "utf8",
    mtime: Math.round(st.mtimeMs),
    language: binary ? undefined : guessLanguage(rel),
  };
}

export async function writeFileContent(root: string, relPath: string, content: string): Promise<number> {
  const rel = toPosixRel(relPath);
  if (!rel) throw new RpcError("invalid_path", "A file path is required");
  const abs = resolveInside(root, rel);
  try {
    const st = await fsp.stat(abs);
    if (st.isDirectory()) throw new RpcError("is_directory", `Is a directory: ${rel}`);
  } catch (e) {
    if (e instanceof RpcError) throw e;
  }
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, "utf8");
  return Math.round((await fsp.stat(abs)).mtimeMs);
}

export async function createEntry(root: string, relPath: string, type: "file" | "dir"): Promise<void> {
  const rel = toPosixRel(relPath);
  if (!rel) throw new RpcError("invalid_path", "A path is required");
  const abs = resolveInside(root, rel);
  if (fs.existsSync(abs)) throw new RpcError("already_exists", `Already exists: ${rel}`);
  if (type === "dir") {
    await fsp.mkdir(abs, { recursive: true });
  } else {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, "", { flag: "wx" });
  }
}

export async function renameEntry(root: string, from: string, to: string): Promise<void> {
  const fromRel = toPosixRel(from);
  const toRel = toPosixRel(to);
  if (!fromRel || !toRel) throw new RpcError("invalid_path", "Cannot rename the project root");
  const a = resolveInside(root, fromRel);
  const b = resolveInside(root, toRel);
  if (!fs.existsSync(a)) throw new RpcError("not_found", `Not found: ${fromRel}`);
  const caseOnly = a.toLowerCase() === b.toLowerCase() && a !== b;
  if (!caseOnly && fs.existsSync(b)) throw new RpcError("already_exists", `Target already exists: ${toRel}`);
  await fsp.mkdir(path.dirname(b), { recursive: true });
  if (caseOnly) {
    // case-only rename on case-insensitive file systems
    const tmp = `${a}.__hipide_tmp_${Date.now()}`;
    await fsp.rename(a, tmp);
    await fsp.rename(tmp, b);
  } else {
    try {
      await fsp.rename(a, b);
    } catch (e: any) {
      if (e?.code === "EXDEV") {
        await fsp.cp(a, b, { recursive: true });
        await fsp.rm(a, { recursive: true, force: true });
      } else throw e;
    }
  }
}

/** Copy a file or folder; "a.ts" becomes "a copy.ts", "a copy 2.ts"… when the target exists. Returns the path used. */
export async function copyEntry(root: string, from: string, to: string): Promise<string> {
  const fromRel = toPosixRel(from);
  const toRel = toPosixRel(to);
  if (!fromRel || !toRel) throw new RpcError("invalid_path", "Cannot copy the project root");
  const src = resolveInside(root, fromRel);
  if (!fs.existsSync(src)) throw new RpcError("not_found", `Not found: ${fromRel}`);
  if (toRel.startsWith(fromRel + "/")) throw new RpcError("invalid_path", "Cannot copy a folder into itself");
  const dir = path.posix.dirname(toRel);
  const ext = fs.statSync(src).isDirectory() ? "" : path.posix.extname(toRel);
  const stem = path.posix.basename(toRel, ext);
  let target = toRel;
  for (let n = 1; fs.existsSync(resolveInside(root, target)); n++) target = path.posix.join(dir, `${stem} copy${n > 1 ? ` ${n}` : ""}${ext}`);
  await fsp.cp(src, resolveInside(root, target), { recursive: true, errorOnExist: true, force: false });
  return target;
}

export async function deleteEntry(root: string, relPath: string): Promise<void> {
  const rel = toPosixRel(relPath);
  if (!rel) throw new RpcError("invalid_path", "Refusing to delete the project root");
  const abs = resolveInside(root, rel);
  if (!fs.existsSync(abs)) {
    try {
      await fsp.lstat(abs); // broken symlink
    } catch {
      throw new RpcError("not_found", `Not found: ${rel}`);
    }
  }
  await fsp.rm(abs, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

// ───────────────────────── file listing + fuzzy find ─────────────────────────

/** All non-ignored files (posix rel paths), skipping heavy dirs. */
export async function listAllFiles(root: string, rules: IgnoreRules, cap = MAX_LIST_FILES): Promise<string[]> {
  const out: string[] = [];
  const queue: string[] = [""];
  while (queue.length && out.length < cap) {
    const batch = queue.splice(0, 32);
    await Promise.all(
      batch.map(async (rel) => {
        const abs = rel ? path.join(root, ...rel.split("/")) : root;
        let entries: fs.Dirent[];
        try {
          entries = await fsp.readdir(abs, { withFileTypes: true });
        } catch {
          return;
        }
        for (const d of entries) {
          const childRel = rel ? `${rel}/${d.name}` : d.name;
          let type: "file" | "dir" | null = d.isDirectory() ? "dir" : d.isFile() ? "file" : null;
          if (!type && d.isSymbolicLink()) {
            // include symlinked files, never follow symlinked dirs (cycles)
            try {
              if ((await fsp.stat(path.join(abs, d.name))).isFile()) type = "file";
            } catch {
              /* broken */
            }
          }
          if (!type) continue;
          if (type === "dir" && HEAVY_DIRS.has(d.name)) continue;
          if (rules.isIgnored(childRel, type === "dir")) continue;
          if (type === "dir") queue.push(childRel);
          else if (out.length < cap) out.push(childRel);
        }
      }),
    );
  }
  return out;
}

const BOUNDARY = new Set(["/", "_", "-", ".", " ", "@"]);

/** Fuzzy subsequence score; null = no match. Higher is better. */
export function fuzzyScore(query: string, file: string): number | null {
  const q = query.toLowerCase().replace(/\\/g, "/").replace(/\s+/g, "");
  if (!q) return 0;
  const lower = file.toLowerCase();
  const baseStart = lower.lastIndexOf("/") + 1;
  const base = lower.slice(baseStart);
  const lenPenalty = file.length * 0.5;

  const inBase = base.indexOf(q);
  if (inBase >= 0) return 10_000 + (inBase === 0 ? 2_000 : 0) + (base.length === q.length ? 3_000 : 0) - lenPenalty;
  const inPath = lower.indexOf(q);
  if (inPath >= 0) return 6_000 + (inPath === 0 || BOUNDARY.has(lower[inPath - 1]) ? 500 : 0) - lenPenalty;

  // subsequence: walk right-to-left so the tail of the query prefers the basename
  let score = 0;
  let qi = q.length - 1;
  let prevMatch = -2;
  for (let i = lower.length - 1; i >= 0 && qi >= 0; i--) {
    if (lower[i] !== q[qi]) continue;
    let s = 10;
    if (prevMatch === i + 1) s += 15; // consecutive
    const prev = i > 0 ? file[i - 1] : "/";
    if (BOUNDARY.has(prev)) s += 20;
    else if (file[i] !== lower[i] && prev === prev.toLowerCase()) s += 15; // camelCase hump
    if (i >= baseStart) s += 12;
    score += s;
    prevMatch = i;
    qi--;
  }
  if (qi >= 0) return null;
  return score - lenPenalty;
}

export function fuzzyFind(files: string[], query: string, limit: number): string[] {
  const q = query.trim();
  if (!q) {
    return [...files].sort((a, b) => a.length - b.length || cmp(a, b)).slice(0, limit);
  }
  const scored: Array<{ f: string; s: number }> = [];
  for (const f of files) {
    const s = fuzzyScore(q, f);
    if (s !== null) scored.push({ f, s });
  }
  scored.sort((a, b) => b.s - a.s || a.f.length - b.f.length);
  return scored.slice(0, limit).map((x) => x.f);
}

// ───────────────────────── search ─────────────────────────

export interface SearchOptions {
  query: string;
  regex?: boolean;
  glob?: string;
  limit?: number;
  /** true/false; undefined = smart case (sensitive only when the query has uppercase) */
  caseSensitive?: boolean;
  wholeWord?: boolean;
}

let rgPathCache: string | null | undefined;
export function findRipgrep(): string | null {
  if (rgPathCache !== undefined) return rgPathCache;
  rgPathCache = null;
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const r = spawnSync(cmd, ["rg"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const first = r.status === 0 ? r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : undefined;
    if (first) rgPathCache = first;
  } catch {
    /* not found */
  }
  return rgPathCache;
}

function parseGlobs(glob?: string): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const raw of (glob ?? "").split(",")) {
    const g = raw.trim();
    if (!g) continue;
    if (g.startsWith("!")) exclude.push(g.slice(1));
    else include.push(g);
  }
  return { include, exclude };
}

function globMatch(file: string, pattern: string): boolean {
  const p = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = p.includes("/") ? file : file.split("/").pop()!;
  try {
    if (path.posix.matchesGlob(target, p)) return true;
    // "src" or "src/" style: match directory prefixes
    if (p.includes("/") || !/[*?[{]/.test(p)) {
      const dir = p.replace(/\/+$/, "");
      if (file === dir || file.startsWith(dir + "/")) return true;
      if (!p.includes("/") && file.split("/").slice(0, -1).includes(dir)) return true;
      return path.posix.matchesGlob(file, p.endsWith("/**") ? p : `${p.replace(/\/+$/, "")}/**`);
    }
    return false;
  } catch {
    return false;
  }
}

function isSmartSensitive(o: SearchOptions): boolean {
  return o.caseSensitive ?? /[A-Z]/.test(o.query);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makePreview(line: string, col0: number): string {
  const l = line.replace(/\r?\n$/, "").replace(/\r$/, "");
  if (l.length <= PREVIEW_CHARS) return l;
  const start = Math.max(0, col0 - 80);
  return (start > 0 ? "…" : "") + l.slice(start, start + PREVIEW_CHARS) + "…";
}

export async function searchText(root: string, rules: IgnoreRules, files: () => Promise<string[]>, opts: SearchOptions): Promise<SearchHit[]> {
  if (!opts.query) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 500));
  // validate regex up front for a clear error
  if (opts.regex) {
    try {
      new RegExp(opts.query);
    } catch (e: any) {
      throw new RpcError("bad_regex", `Invalid regular expression: ${e?.message ?? e}`);
    }
  }
  const rg = findRipgrep();
  if (rg) {
    try {
      return await searchWithRipgrep(rg, root, opts, limit);
    } catch {
      /* fall back to JS */
    }
  }
  return searchWithJs(root, await files(), opts, limit);
}

function searchWithRipgrep(rg: string, root: string, opts: SearchOptions, limit: number): Promise<SearchHit[]> {
  return new Promise((resolve, reject) => {
    const args = ["--json", "--no-require-git", "--hidden", "--max-filesize", "2M", "--max-columns", "2000", "-g", "!.git", "-g", "!node_modules"];
    if (!opts.regex) args.push("-F");
    if (opts.wholeWord) args.push("-w");
    args.push(isSmartSensitive(opts) ? "-s" : "-i");
    const { include, exclude } = parseGlobs(opts.glob);
    for (const g of include) args.push("-g", g);
    for (const g of exclude) args.push("-g", `!${g}`);
    args.push("-e", opts.query, "--", ".");
    const child = spawn(rg, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const hits: SearchHit[] = [];
    let buf = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(hits);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (done) return;
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{"type":"match"')) continue;
        try {
          const m = JSON.parse(line).data;
          const text: string = m.lines?.text ?? "";
          const file = toPosixRel(m.path?.text ?? "");
          if (!file) continue;
          const subs: Array<{ start: number }> = m.submatches?.length ? m.submatches : [{ start: 0 }];
          for (const sm of subs) {
            const col0 = Buffer.from(text, "utf8").subarray(0, sm.start).toString("utf8").length;
            hits.push({ path: file, line: m.line_number ?? 0, col: col0 + 1, preview: makePreview(text, col0) });
            if (hits.length >= limit) break;
          }
        } catch {
          /* malformed line */
        }
        if (hits.length >= limit) {
          child.kill();
          finish();
          return;
        }
      }
    });
    child.on("error", (e) => (done ? undefined : reject(e)));
    child.on("close", (code) => {
      if (done) return;
      // 0 = matches, 1 = no matches, 2 = error (partial results are still useful)
      if (code === 0 || code === 1 || hits.length) finish();
      else if (code === 2) finish();
      else reject(new Error(`rg exited with ${code}`));
    });
  });
}

async function searchWithJs(root: string, files: string[], opts: SearchOptions, limit: number): Promise<SearchHit[]> {
  const { include, exclude } = parseGlobs(opts.glob);
  let source = opts.regex ? opts.query : escapeRegex(opts.query);
  if (opts.wholeWord) source = `\\b(?:${source})\\b`;
  const re = new RegExp(source, isSmartSensitive(opts) ? "gu" : "giu");
  const hits: SearchHit[] = [];
  const candidates = files.filter(
    (f) => (!include.length || include.some((g) => globMatch(f, g))) && !exclude.some((g) => globMatch(f, g)),
  );
  for (let i = 0; i < candidates.length && hits.length < limit; i += 16) {
    const chunk = candidates.slice(i, i + 16);
    const results = await Promise.all(
      chunk.map(async (f) => {
        const abs = path.join(root, ...f.split("/"));
        try {
          const st = await fsp.stat(abs);
          if (st.size > MAX_SEARCH_FILE_BYTES || st.size === 0) return [];
          const buf = await fsp.readFile(abs);
          if (isBinary(buf)) return [];
          const text = buf.toString("utf8");
          const out: SearchHit[] = [];
          const lines = text.split("\n");
          const localRe = new RegExp(re.source, re.flags);
          for (let ln = 0; ln < lines.length && out.length < limit; ln++) {
            const line = lines[ln];
            localRe.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = localRe.exec(line))) {
              out.push({ path: f, line: ln + 1, col: m.index + 1, preview: makePreview(line, m.index) });
              if (m[0].length === 0) localRe.lastIndex++;
              if (out.length >= limit) break;
            }
          }
          return out;
        } catch {
          return [];
        }
      }),
    );
    for (const r of results) {
      for (const h of r) {
        if (hits.length >= limit) break;
        hits.push(h);
      }
    }
  }
  return hits;
}

export { relOf };
