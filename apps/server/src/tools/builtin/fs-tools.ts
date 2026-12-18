import fsp from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import type { Tool, ToolContext, ToolResult } from "../types.ts";
import { unifiedDiff } from "../diff.ts";
import { applyEdits, type EditOp } from "./edit-logic.ts";
import {
  ALWAYS_SKIP,
  IgnoreChecker,
  clampInt,
  emitFsChanged,
  errMsg,
  fail,
  isBinaryBuffer,
  notFound,
  ok,
  relOf,
  resolvePath,
  statOrNull,
  str,
  toPosix,
} from "./util.ts";

const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_READ_BYTES = 20 * 1024 * 1024;

// ---------------------------------------------------------------- read_file
export const readFileTool: Tool = {
  name: "read_file",
  category: "fs",
  readOnly: true,
  description: [
    "Read a text file from the project. Path is relative to the project root.",
    "Output is numbered like `cat -n` (line number, TAB, content); the numbers are NOT part of the file – never include them in edit_file old_string.",
    `By default returns up to ${DEFAULT_READ_LIMIT} lines from the start; for large files pass offset (1-based line) and limit to page through.`,
    `Lines longer than ${MAX_LINE_CHARS} characters are cut. Binary files are refused.`,
    "Always read a file before editing it. Prefer reading several relevant files in parallel over guessing their contents.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the project root, e.g. src/app.ts" },
      offset: { type: "integer", minimum: 1, description: "1-based line number to start from (default 1)" },
      limit: { type: "integer", minimum: 1, description: `Max number of lines to return (default ${DEFAULT_READ_LIMIT})` },
    },
    required: ["path"],
    additionalProperties: false,
  },
  summarize: (i) => `Read ${i?.path ?? "?"}`,
  async execute(input, tctx) {
    const { abs, rel } = resolvePath(tctx, input?.path);
    const st = await statOrNull(abs);
    if (!st) return notFound(tctx, abs, rel);
    if (st.isDirectory()) return fail(`${rel} is a directory. Use list_dir to see its contents.`);
    if (st.size > MAX_READ_BYTES) return fail(`${rel} is too large (${(st.size / 1048576).toFixed(1)} MB). Use grep to search it instead.`);
    const buf = await fsp.readFile(abs);
    if (isBinaryBuffer(buf)) return fail(`${rel} looks like a binary file (${st.size} bytes) and cannot be read as text.`);
    const text = buf.toString("utf8").replace(/^\uFEFF/, "");
    if (text === "") return ok(`(${rel} is empty)`);
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const total = lines.length;
    const offset = clampInt(input?.offset, 1, 1, Number.MAX_SAFE_INTEGER);
    const limit = clampInt(input?.limit, DEFAULT_READ_LIMIT, 1, 100_000);
    if (offset > total) return fail(`offset ${offset} is beyond the end of ${rel} (${total} lines).`);
    const end = Math.min(total, offset - 1 + limit);
    const out: string[] = [];
    let cut = 0;
    for (let i = offset - 1; i < end; i++) {
      let l = lines[i].replace(/\r$/, "");
      if (l.length > MAX_LINE_CHARS) {
        l = l.slice(0, MAX_LINE_CHARS) + ` … [line truncated, ${l.length - MAX_LINE_CHARS} more chars]`;
        cut++;
      }
      out.push(`${String(i + 1).padStart(6)}\t${l}`);
    }
    let body = out.join("\n");
    const notes: string[] = [];
    if (offset > 1 || end < total) notes.push(`Showing lines ${offset}-${end} of ${total}.`);
    if (end < total) notes.push(`File continues – call read_file with offset=${end + 1} to read more.`);
    if (cut) notes.push(`${cut} long line(s) were truncated.`);
    if (notes.length) body += `\n\n(${notes.join(" ")})`;
    return ok(body);
  },
};

// ---------------------------------------------------------------- write_file
function countLines(s: string): number {
  if (s === "") return 0;
  const n = s.split("\n").length;
  return s.endsWith("\n") ? n - 1 : n;
}

export const writeFileTool: Tool = {
  name: "write_file",
  category: "fs",
  readOnly: false,
  description: [
    "Create a new file or completely overwrite an existing one with `content`. Parent directories are created automatically.",
    "For changing part of an existing file prefer edit_file (smaller, safer, easier to review). If you overwrite an existing file, read it first.",
    "Write the complete file content – never use placeholders like `// ... rest unchanged`.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the project root" },
      content: { type: "string", description: "The full new content of the file" },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  summarize: (i) => `Write ${i?.path ?? "?"} (${typeof i?.content === "string" ? countLines(i.content) : 0} lines)`,
  async execute(input, tctx) {
    const { abs, rel } = resolvePath(tctx, input?.path);
    const content = str(input?.content, "content");
    if (rel === ".") return fail("path must point to a file, not the project root.");
    const st = await statOrNull(abs);
    if (st?.isDirectory()) return fail(`${rel} is a directory.`);
    let before: string | null = null;
    if (st) {
      const buf = await fsp.readFile(abs);
      before = isBinaryBuffer(buf) ? "" : buf.toString("utf8");
    }
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, "utf8");
    emitFsChanged(tctx, [rel]);
    const d = unifiedDiff(rel, before, content);
    const lines = countLines(content);
    const msg =
      before === null
        ? `Created ${rel} (${lines} lines).`
        : before === content
          ? `${rel} already had exactly this content (no change).`
          : `Overwrote ${rel} (+${d.added} -${d.removed}).`;
    return ok(msg, d.patch ? { parts: [{ type: "diff", path: rel, patch: d.patch, added: d.added, removed: d.removed }] } : undefined);
  },
};

// ---------------------------------------------------------------- edit_file
export const editFileTool: Tool = {
  name: "edit_file",
  category: "fs",
  readOnly: false,
  description: [
    "Edit an existing file by exact string replacement. `edits` are applied in order, each on the result of the previous one; if any edit fails, nothing is written.",
    "Rules: old_string must match the file EXACTLY (whitespace, indentation, line breaks) – copy it from read_file output WITHOUT the line-number prefix.",
    "old_string must be unique in the file: include 2-4 surrounding lines of context if needed, or set replace_all: true to replace every occurrence (useful for renames).",
    "Keep edits minimal and focused. Read the file first. To create a new file use write_file.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path relative to the project root" },
      edits: {
        type: "array",
        minItems: 1,
        description: "Replacements applied sequentially",
        items: {
          type: "object",
          properties: {
            old_string: { type: "string", description: "Exact existing text to replace (must be unique unless replace_all)" },
            new_string: { type: "string", description: "Replacement text (may be empty to delete)" },
            replace_all: { type: "boolean", description: "Replace all occurrences (default false)" },
          },
          required: ["old_string", "new_string"],
          additionalProperties: false,
        },
      },
    },
    required: ["path", "edits"],
    additionalProperties: false,
  },
  summarize: (i) => {
    const n = Array.isArray(i?.edits) ? i.edits.length : 0;
    return `Edit ${i?.path ?? "?"} (${n} edit${n === 1 ? "" : "s"})`;
  },
  async execute(input, tctx) {
    const { abs, rel } = resolvePath(tctx, input?.path);
    // be lenient: accept a single {old_string,new_string} at top level too
    let edits: EditOp[] = input?.edits;
    // some models send the array JSON-encoded as a string
    if (typeof edits === "string") {
      try {
        edits = JSON.parse(edits);
      } catch {
        return fail('"edits" must be an array of {old_string, new_string, replace_all?} objects.');
      }
    }
    if (edits && !Array.isArray(edits) && typeof edits === "object") edits = [edits as EditOp];
    if (!Array.isArray(edits) && typeof input?.old_string === "string") {
      edits = [{ old_string: input.old_string, new_string: input.new_string ?? "", replace_all: input.replace_all }];
    }
    const st = await statOrNull(abs);
    if (!st) {
      const r = await notFound(tctx, abs, rel);
      return fail(r.content + "\nTo create a new file use write_file.");
    }
    if (st.isDirectory()) return fail(`${rel} is a directory.`);
    const buf = await fsp.readFile(abs);
    if (isBinaryBuffer(buf)) return fail(`${rel} is a binary file and cannot be edited.`);
    let before = buf.toString("utf8");
    const bom = before.startsWith("\uFEFF");
    if (bom) before = before.slice(1);
    const res = applyEdits(before, edits);
    if (!res.ok) return fail(`Edit failed for ${rel}: ${res.error}`);
    if (res.content === before) return ok(`No changes – ${rel} already contains the result.`);
    await fsp.writeFile(abs, (bom ? "\uFEFF" : "") + res.content, "utf8");
    emitFsChanged(tctx, [rel]);
    const d = unifiedDiff(rel, before, res.content);
    return ok(`Edited ${rel}: ${res.replacements} replacement${res.replacements === 1 ? "" : "s"} (+${d.added} -${d.removed}).`, {
      parts: [{ type: "diff", path: rel, patch: d.patch, added: d.added, removed: d.removed }],
    });
  },
};

// ---------------------------------------------------------------- list_dir
const MAX_LIST_ENTRIES = 1000;

export const listDirTool: Tool = {
  name: "list_dir",
  category: "fs",
  readOnly: true,
  description: [
    "List a directory as an indented tree (directories end with `/`). Respects .gitignore and skips node_modules and .git.",
    "path defaults to the project root; depth defaults to 2 (max 8). Use glob to find files by pattern and grep to search contents.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory relative to the project root (default: root)" },
      depth: { type: "integer", minimum: 1, maximum: 8, description: "How many levels deep to list (default 2)" },
    },
    additionalProperties: false,
  },
  summarize: (i) => `List ${i?.path || "."}`,
  async execute(input, tctx) {
    const { abs, rel } = resolvePath(tctx, input?.path);
    const st = await statOrNull(abs);
    if (!st) return notFound(tctx, abs, rel);
    if (!st.isDirectory()) return fail(`${rel} is a file, not a directory. Use read_file to read it.`);
    const depth = clampInt(input?.depth, 2, 1, 8);
    const ig = new IgnoreChecker(tctx.projectRoot);
    const out: string[] = [`${rel === "." ? "." : rel}/`];
    let count = 0;
    let truncated = false;

    const walk = async (dir: string, level: number, indent: string): Promise<void> => {
      if (truncated) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (e) {
        out.push(`${indent}[unreadable: ${errMsg(e)}]`);
        return;
      }
      const typed = await Promise.all(
        entries.map(async (e) => ({
          name: e.name,
          // symlinks: follow once to see whether they point at a directory (never recursed into, see below)
          dir: e.isDirectory() || (e.isSymbolicLink() && !!(await statOrNull(path.join(dir, e.name)))?.isDirectory()),
          link: e.isSymbolicLink(),
        })),
      );
      const items = typed
        .filter((e) => !(e.dir && ALWAYS_SKIP.has(e.name)) && !ig.ignored(path.join(dir, e.name), e.dir))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      for (const it of items) {
        if (count >= MAX_LIST_ENTRIES) {
          truncated = true;
          return;
        }
        count++;
        out.push(`${indent}${it.name}${it.dir ? "/" : ""}${it.link ? " (symlink)" : ""}`);
        if (it.dir && !it.link && level < depth) await walk(path.join(dir, it.name), level + 1, indent + "  ");
      }
    };
    await walk(abs, 1, "  ");
    if (count === 0) out.push("  (empty)");
    if (truncated) out.push(`\n(listing truncated at ${MAX_LIST_ENTRIES} entries – list a subdirectory or use glob)`);
    return ok(out.join("\n"));
  },
};

// ---------------------------------------------------------------- glob
const GLOB_LIMIT = 500;

export const globTool: Tool = {
  name: "glob",
  category: "fs",
  readOnly: true,
  description: [
    "Find files by glob pattern (fast-glob syntax), e.g. `**/*.ts`, `src/**/*.{tsx,css}`, `**/package.json`.",
    "Returns project-relative paths sorted by modification time (newest first), max 500. Respects .gitignore; skips node_modules and .git.",
    "A pattern without `/` matches at any depth (e.g. `*.md` = `**/*.md`). Use grep to search file contents.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern" },
      path: { type: "string", description: "Directory to search in, relative to the project root (default: root)" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  summarize: (i) => `Glob ${i?.pattern ?? ""}${i?.path ? ` in ${i.path}` : ""}`,
  async execute(input, tctx) {
    let pattern = str(input?.pattern, "pattern").trim();
    if (!pattern) return fail("pattern is empty");
    const { abs, rel } = resolvePath(tctx, input?.path);
    const st = await statOrNull(abs);
    if (!st?.isDirectory()) return fail(`${rel} is not a directory.`);
    pattern = toPosix(pattern).replace(/^\.\//, "");
    if (!pattern.includes("/")) pattern = `**/${pattern}`;
    const files = await globFiles(tctx, abs, [pattern]);
    if (!files.length) return ok(`No files match ${input.pattern}${rel !== "." ? ` in ${rel}` : ""}.`);
    files.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
    const shown = files.slice(0, GLOB_LIMIT).map((f) => f.rel);
    let body = shown.join("\n");
    if (files.length > GLOB_LIMIT) body += `\n\n(${files.length - GLOB_LIMIT} more files not shown – use a more specific pattern)`;
    return ok(body);
  },
};

/** fast-glob + .gitignore filtering. Returns project-relative paths with mtimes. */
export async function globFiles(tctx: ToolContext, cwd: string, patterns: string[]): Promise<Array<{ rel: string; abs: string; mtime: number }>> {
  const entries = await fg(patterns, {
    cwd,
    dot: true,
    onlyFiles: true,
    absolute: true,
    followSymbolicLinks: false,
    suppressErrors: true,
    stats: true,
    ignore: ["**/node_modules/**", "**/.git/**", "**/.hg/**", "**/.svn/**"],
  });
  const ig = new IgnoreChecker(tctx.projectRoot);
  const out: Array<{ rel: string; abs: string; mtime: number }> = [];
  for (const e of entries) {
    const abs = path.resolve(e.path);
    if (ig.ignored(abs, false)) continue;
    out.push({ abs, rel: relOf(tctx.projectRoot, abs), mtime: e.stats?.mtimeMs ?? 0 });
  }
  return out;
}

export type { ToolResult };
