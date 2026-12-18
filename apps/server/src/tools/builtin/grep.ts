import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Tool, ToolContext, ToolResult } from "../types.ts";
import { globFiles } from "./fs-tools.ts";
import { IgnoreChecker, MAX_OUTPUT_CHARS, clampInt, errMsg, fail, isBinaryBuffer, ok, relOf, resolvePath, statOrNull, str, toPosix } from "./util.ts";

type Mode = "content" | "files" | "count";

const MAX_CONTENT_LINES = 400;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

let rgPathCache: string | null | undefined;

/** locate ripgrep on PATH (cached) */
export function findRipgrep(): string | null {
  if (rgPathCache !== undefined) return rgPathCache;
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  const names = process.platform === "win32" ? exts.map((e) => "rg" + e.toLowerCase()).concat(["rg.exe"]) : ["rg"];
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir.replace(/^"|"$/g, ""), n);
      try {
        if (fs.statSync(p).isFile()) return (rgPathCache = p);
      } catch {
        /* not here */
      }
    }
  }
  return (rgPathCache = null);
}

export const grepTool: Tool = {
  name: "grep",
  category: "fs",
  readOnly: true,
  description: [
    "Search file contents with a regular expression (ripgrep syntax, e.g. `function\\s+\\w+`, `TODO|FIXME`; escape literal braces/parens).",
    "output_mode: `files` (default – matching file paths only), `content` (matching lines as path:line:text, supports context), `count` (matches per file).",
    "Narrow with path (directory or file) and glob (e.g. `*.ts`, `src/**/*.{ts,tsx}`). Respects .gitignore; skips node_modules, .git and binary files.",
    "Start with files mode to locate, then content mode with context to inspect. Use this instead of running grep/rg via bash.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for" },
      path: { type: "string", description: "File or directory relative to the project root (default: root)" },
      glob: { type: "string", description: "Only search files matching this glob, e.g. *.ts or src/**/*.tsx" },
      case_insensitive: { type: "boolean", description: "Case-insensitive search (default false)" },
      context: { type: "integer", minimum: 0, maximum: 20, description: "Lines of context around each match (content mode only)" },
      output_mode: { type: "string", enum: ["content", "files", "count"], description: "What to return (default files)" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  summarize: (i) => `Search "${i?.pattern ?? ""}"${i?.path ? ` in ${i.path}` : ""}${i?.glob ? ` (${i.glob})` : ""}`,
  async execute(input, tctx) {
    const pattern = str(input?.pattern, "pattern");
    if (!pattern) return fail("pattern is empty");
    const mode: Mode = input?.output_mode === "content" || input?.output_mode === "count" ? input.output_mode : "files";
    const ci = !!input?.case_insensitive;
    const context = mode === "content" ? clampInt(input?.context, 0, 0, 20) : 0;
    const glob = typeof input?.glob === "string" && input.glob.trim() ? toPosix(input.glob.trim()) : undefined;
    const { abs, rel } = resolvePath(tctx, input?.path);
    const st = await statOrNull(abs);
    if (!st) return fail(`Path not found: ${rel}`);

    const rg = findRipgrep();
    let result: string;
    if (rg) {
      try {
        result = await runRipgrep(rg, tctx, { pattern, rel, mode, ci, context, glob });
      } catch (e) {
        tctx.app.log.warn("grep: ripgrep failed, using JS fallback", errMsg(e));
        result = await jsGrep(tctx, abs, st.isDirectory(), { pattern, mode, ci, context, glob });
      }
    } else {
      result = await jsGrep(tctx, abs, st.isDirectory(), { pattern, mode, ci, context, glob });
    }
    return ok(result);
  },
};

interface GrepOpts {
  pattern: string;
  mode: Mode;
  ci: boolean;
  context: number;
  glob?: string;
}

function finalize(lines: string[], mode: Mode, header?: string): string {
  if (!lines.length) return "No matches found.";
  let out: string[] = lines;
  let note = "";
  if (mode === "content" && lines.length > MAX_CONTENT_LINES) {
    out = lines.slice(0, MAX_CONTENT_LINES);
    note = `\n\n(${lines.length - MAX_CONTENT_LINES} more lines not shown – narrow the search with path/glob or use files mode)`;
  } else if (mode !== "content" && lines.length > 500) {
    out = lines.slice(0, 500);
    note = `\n\n(${lines.length - 500} more files not shown)`;
  }
  let s = (header ? header + "\n" : "") + out.join("\n");
  if (s.length > MAX_OUTPUT_CHARS) s = s.slice(0, MAX_OUTPUT_CHARS) + "\n... [output truncated]";
  return s + note;
}

function runRipgrep(rg: string, tctx: ToolContext, o: GrepOpts & { rel: string }): Promise<string> {
  const args = ["--color", "never", "--no-messages", "--hidden", "--glob", "!.git", "--glob", "!node_modules", "--max-columns", "500", "--max-columns-preview", "--path-separator", "/"];
  if (o.ci) args.push("-i");
  if (o.glob) {
    args.push("--glob", o.glob);
  }
  if (o.mode === "files") args.push("--files-with-matches");
  else if (o.mode === "count") args.push("--count-matches");
  else {
    args.push("--line-number", "--no-heading", "--with-filename");
    if (o.context) args.push("-C", String(o.context));
  }
  args.push("--regexp", o.pattern, "--", o.rel === "." ? "." : o.rel);

  return new Promise((resolve, reject) => {
    const child = spawn(rg, args, { cwd: tctx.projectRoot, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let killed = false;
    const onAbort = () => {
      killed = true;
      child.kill();
    };
    tctx.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      out += d;
      if (out.length > MAX_OUTPUT_CHARS * 4) {
        killed = true;
        child.kill();
      }
    });
    child.stderr.on("data", (d: string) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      tctx.signal?.removeEventListener("abort", onAbort);
      if (code === 2 && !out && !killed) return reject(new Error(err.trim() || "ripgrep error"));
      if (code === 2 && err.trim() && !out) return resolve(`grep error: ${err.trim()}`);
      const lines = out
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => l.replace(/^\.\//, ""));
      if (o.mode === "files") lines.sort();
      resolve(finalize(lines, o.mode));
    });
  });
}

async function jsGrep(tctx: ToolContext, abs: string, isDir: boolean, o: GrepOpts): Promise<string> {
  let re: RegExp;
  try {
    re = new RegExp(o.pattern, o.ci ? "i" : "");
  } catch (e) {
    return `Invalid regular expression: ${errMsg(e)}`;
  }
  let files: string[];
  if (isDir) {
    const g = o.glob ? (o.glob.includes("/") ? o.glob : `**/${o.glob}`) : "**/*";
    files = (await globFiles(tctx, abs, [g])).map((f) => f.abs).sort();
  } else {
    files = [abs];
  }
  const ig = new IgnoreChecker(tctx.projectRoot);
  const results: string[] = [];
  let contentLines = 0;
  for (const f of files) {
    if (tctx.signal?.aborted) break;
    if (contentLines > MAX_CONTENT_LINES * 2) break;
    if (isDir && ig.ignored(f, false)) continue;
    let buf: Buffer;
    try {
      const st = await fsp.stat(f);
      if (st.size > MAX_FILE_BYTES) continue;
      buf = await fsp.readFile(f);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;
    const rel = relOf(tctx.projectRoot, f);
    const lines = buf.toString("utf8").split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (o.mode === "files") {
      if (lines.some((l) => re.test(l))) results.push(rel);
      continue;
    }
    if (o.mode === "count") {
      const g = new RegExp(re.source, re.flags + "g");
      let n = 0;
      for (const l of lines) n += (l.match(g) ?? []).length;
      if (n) results.push(`${rel}:${n}`);
      continue;
    }
    const hits: number[] = [];
    lines.forEach((l, i) => {
      if (re.test(l)) hits.push(i);
    });
    if (!hits.length) continue;
    const show = new Map<number, boolean>(); // line -> isMatch
    for (const h of hits) {
      for (let i = Math.max(0, h - o.context); i <= Math.min(lines.length - 1, h + o.context); i++) {
        if (!show.has(i)) show.set(i, false);
      }
      show.set(h, true);
    }
    const idx = [...show.keys()].sort((a, b) => a - b);
    let prev = -2;
    for (const i of idx) {
      if (o.context && prev >= 0 && i > prev + 1) results.push("--");
      const isMatch = show.get(i);
      let text = lines[i];
      if (text.length > 500) text = text.slice(0, 500) + " …";
      results.push(`${rel}${isMatch ? ":" : "-"}${i + 1}${isMatch ? ":" : "-"}${text}`);
      contentLines++;
      prev = i;
    }
  }
  return finalize(results, o.mode);
}

export type { ToolResult };
