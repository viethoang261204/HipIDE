import fs from "node:fs";
import path from "node:path";
import { simpleGit } from "simple-git";
import type { Tool } from "../types.ts";
import { MAX_OUTPUT_CHARS, clampInt, emitFsChanged, errMsg, fail, ok, resolvePath, str, truncateHead, truncateMiddle } from "./util.ts";

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;

/** Which shell ctx.workspace.exec will use (mirrors the workspace convention). */
export function detectShell(): string {
  if (process.platform !== "win32") return "bash (falls back to sh)";
  const candidates = [
    process.env.HIPIDE_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : undefined,
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return "Git Bash";
  }
  return "PowerShell";
}

function bashDescription(): string {
  const shell = detectShell();
  const lines = [
    `Run a shell command in the project root and return its combined stdout/stderr and exit code. Shell: ${shell}${process.platform === "win32" ? " on Windows" : ""}.`,
  ];
  if (shell === "Git Bash") lines.push("Use POSIX/bash syntax (forward slashes, `&&`, `$VAR`, heredocs). Windows executables (node, npm, git, python) are on PATH.");
  else if (shell === "PowerShell") lines.push("Use PowerShell syntax: `;` to chain (no `&&` in Windows PowerShell 5.1), `$env:VAR`, `Get-ChildItem`, etc.");
  lines.push(
    `Default timeout ${DEFAULT_TIMEOUT / 1000}s, max ${MAX_TIMEOUT / 1000}s (timeout_ms). Output over ${MAX_OUTPUT_CHARS} chars is truncated (head + tail kept).`,
    "Each call starts a fresh shell in the project root (cd does not persist) – chain commands or use paths instead.",
    "Use for builds, tests, package managers, git and running scripts. Do NOT use it to read, search or edit files – use read_file, grep, glob, list_dir, edit_file and write_file instead.",
    "Never run interactive commands (editors, prompts, `git rebase -i`) or long-running servers in the foreground; pass non-interactive flags (e.g. `--yes`, `CI=1`).",
    "Give a short `description` of what the command does (shown to the user in approval dialogs).",
  );
  return lines.join("\n");
}

export const bashTool: Tool = {
  name: "bash",
  category: "shell",
  readOnly: false,
  description: bashDescription(),
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to run" },
      timeout_ms: { type: "integer", minimum: 1000, maximum: MAX_TIMEOUT, description: `Timeout in milliseconds (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT})` },
      description: { type: "string", description: "5-10 word description of what the command does, e.g. 'Run the unit tests'" },
    },
    required: ["command"],
    additionalProperties: false,
  },
  summarize: (i) => {
    const cmd = typeof i?.command === "string" ? i.command.replace(/\s+/g, " ").trim() : "";
    const short = cmd.length > 160 ? cmd.slice(0, 157) + "…" : cmd;
    return i?.description ? `Run: ${short}  — ${i.description}` : `Run: ${short}`;
  },
  async execute(input, tctx) {
    const command = str(input?.command, "command").trim();
    if (!command) return fail("command is empty");
    const timeoutMs = clampInt(input?.timeout_ms, DEFAULT_TIMEOUT, 1000, MAX_TIMEOUT);
    let res;
    try {
      res = await tctx.app.workspace.exec(tctx.projectId, command, {
        timeoutMs,
        signal: tctx.signal,
        onData: tctx.onOutput,
      });
    } catch (e) {
      return fail(`Failed to start command: ${errMsg(e)}`);
    }
    // the command may have changed anything – tell the UI to refresh (empty paths = unknown/any)
    emitFsChanged(tctx, []);
    const output = truncateMiddle(res.output.replace(/\r\n/g, "\n").trimEnd());
    const tail: string[] = [];
    if (res.timedOut) tail.push(`Command timed out after ${timeoutMs / 1000}s and was killed.`);
    else if (tctx.signal?.aborted) tail.push("Command was cancelled.");
    tail.push(`Exit code: ${res.exitCode ?? "none"}`);
    const content = `${output || "(no output)"}\n\n${tail.join("\n")}`;
    return { content, isError: res.timedOut || res.exitCode !== 0 };
  },
};

async function isRepo(root: string): Promise<boolean> {
  try {
    return await simpleGit({ baseDir: root }).checkIsRepo();
  } catch {
    return false;
  }
}

export const gitStatusTool: Tool = {
  name: "git_status",
  category: "git",
  readOnly: true,
  description: "Show git status of the project: current branch, upstream ahead/behind, and staged / modified / untracked / conflicted files (porcelain codes: XY path). Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  summarize: () => "Git status",
  async execute(_input, tctx) {
    const root = tctx.projectRoot;
    if (!(await isRepo(root))) return ok("Not a git repository.");
    try {
      const st = await simpleGit({ baseDir: root }).status();
      const lines: string[] = [];
      let head = `On branch ${st.current ?? "(detached)"}`;
      if (st.tracking) head += ` (tracking ${st.tracking}${st.ahead ? `, ahead ${st.ahead}` : ""}${st.behind ? `, behind ${st.behind}` : ""})`;
      lines.push(head);
      if (st.files.length === 0) {
        lines.push("Working tree clean.");
      } else {
        lines.push(`${st.files.length} changed file(s):`);
        for (const f of st.files.slice(0, 500)) {
          const code = `${f.index || " "}${f.working_dir || " "}`;
          const from = (f as { from?: string }).from;
          lines.push(`${code} ${from && from !== f.path ? `${from} -> ` : ""}${f.path}`);
        }
        if (st.files.length > 500) lines.push(`… ${st.files.length - 500} more`);
        if (st.conflicted.length) lines.push(`Conflicts: ${st.conflicted.join(", ")}`);
      }
      return ok(lines.join("\n"));
    } catch (e) {
      return fail(`git status failed: ${errMsg(e)}`);
    }
  },
};

export const gitDiffTool: Tool = {
  name: "git_diff",
  category: "git",
  readOnly: true,
  description:
    "Show a unified diff of uncommitted changes (working tree vs HEAD by default, or only staged changes with staged: true), optionally limited to one path. Untracked files are not included (see git_status). Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Limit the diff to this file or directory (relative to the project root)" },
      staged: { type: "boolean", description: "Show only staged (index) changes (default false)" },
    },
    additionalProperties: false,
  },
  summarize: (i) => `Git diff${i?.staged ? " (staged)" : ""}${i?.path ? ` ${i.path}` : ""}`,
  async execute(input, tctx) {
    const root = tctx.projectRoot;
    const rel = input?.path ? resolvePath(tctx, input.path).rel : undefined;
    if (!(await isRepo(root))) return ok("Not a git repository.");
    let diff = "";
    try {
      if (input?.staged) {
        diff = await simpleGit({ baseDir: root }).diff(["--cached", "--no-color", ...(rel && rel !== "." ? ["--", rel] : [])]);
      } else {
        try {
          diff = await tctx.app.workspace.diff(tctx.projectId, rel && rel !== "." ? rel : undefined);
        } catch {
          diff = await simpleGit({ baseDir: root }).diff(["HEAD", "--no-color", ...(rel && rel !== "." ? ["--", rel] : [])]);
        }
      }
    } catch (e) {
      return fail(`git diff failed: ${errMsg(e)}`);
    }
    if (!diff.trim()) return ok(input?.staged ? "No staged changes." : "No changes (working tree matches HEAD).");
    return ok(truncateHead(diff, MAX_OUTPUT_CHARS, "diff truncated – pass path to narrow it"));
  },
};
