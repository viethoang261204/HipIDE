/**
 * What an agent may do without asking. One place for all callers: HipIDE's own tool loop, the approval
 * callback of the CLI agents, and the MCP bridge. The chat mode is read live, so loosening it while agents
 * are working takes effect from their next tool call on. (A CLI agent started in a looser mode does not ask
 * HipIDE about what that mode allowed, so for those a stricter mode starts with the next message.)
 */
import path from "node:path";
import type { AgentProfile, ChatMode, PermissionMode, Thread } from "@hipide/shared";

export interface EffectivePolicy {
  permission: PermissionMode;
  /** judge each call: lower-risk runs, the rest asks */
  auto: boolean;
  plan: boolean;
}

const MODE_TO_PERMISSION: Record<ChatMode, PermissionMode> = {
  manual: "ask",
  "accept-edits": "auto-edit",
  plan: "read-only",
  auto: "ask",
};

/** the chat's mode wins over the agent's own setting, except that a read-only agent always stays read-only */
export function effectivePolicy(agent: Pick<AgentProfile, "permissionMode">, thread: Pick<Thread, "chatMode"> | null | undefined): EffectivePolicy {
  const mode = thread?.chatMode ?? null;
  const plan = mode === "plan";
  if (agent.permissionMode === "read-only") return { permission: "read-only", auto: false, plan };
  if (!mode) return { permission: agent.permissionMode, auto: false, plan: false };
  return { permission: MODE_TO_PERMISSION[mode], auto: mode === "auto", plan };
}

export const PLAN_DENIED = "Not allowed: the chat is in plan mode (read-only). Change nothing; put what you would do in your plan instead.";

export interface ToolCallInfo {
  name: string;
  input: unknown;
  /** HipIDE tools know these; for CLI tools they are derived from the name */
  category?: string;
  readOnly?: boolean;
}

export type Verdict = "allow" | "ask" | "deny";

const EDIT_NAMES = /^(edit|multiedit|write|notebookedit|write_file|edit_file|replace|apply_patch|create_file|str_replace_editor)$/i;
const SHELL_NAMES = /^(bash|shell|powershell|exec|run_shell_command|run_command|local_shell)$/i;

function kindOf(call: ToolCallInfo): "edit" | "shell" | "other" {
  if (call.category === "fs" || EDIT_NAMES.test(call.name)) return "edit";
  if (call.category === "shell" || SHELL_NAMES.test(call.name)) return "shell";
  return "other";
}

export function judge(policy: EffectivePolicy, call: ToolCallInfo, projectRoot: string, ruleAllows: () => boolean): Verdict {
  if (call.readOnly || call.category === "orchestration") return "allow";
  if (policy.permission === "read-only") return "deny";
  if (policy.permission === "full-auto") return "allow";
  if (ruleAllows()) return "allow";
  const kind = kindOf(call);
  if (policy.permission === "auto-edit" && kind === "edit") return "allow";
  if (policy.auto) return isLowRisk(kind, call.input, projectRoot) ? "allow" : "ask";
  return "ask";
}

// ───────────────────────── risk ─────────────────────────
// A heuristic, not a sandbox: anything it does not recognise as harmless asks the user.

function isLowRisk(kind: "edit" | "shell" | "other", input: unknown, root: string): boolean {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, any>;
  if (kind === "edit") {
    const paths = editPaths(i);
    return paths.length > 0 && paths.every((p) => insideProject(p, root) && !/(^|[\\/])(\.git|\.env[^\\/]*)([\\/]|$)/i.test(p));
  }
  if (kind === "shell") {
    const raw = Array.isArray(i.command) ? i.command.join(" ") : (i.command ?? i.cmd);
    const cwd = typeof i.cwd === "string" && i.cwd ? i.cwd : null;
    return typeof raw === "string" && (!cwd || insideProject(cwd, root)) && isLowRiskCommand(raw, root);
  }
  return false;
}

function editPaths(i: Record<string, any>): string[] {
  if (Array.isArray(i.changes)) return i.changes.map((c: any) => (typeof c === "string" ? c : c?.path)).filter((p: unknown): p is string => typeof p === "string" && !!p);
  if (i.changes && typeof i.changes === "object") return Object.keys(i.changes);
  return [i.path, i.file_path, i.filePath, i.notebook_path].filter((p): p is string => typeof p === "string" && !!p);
}

export function insideProject(p: string, root: string): boolean {
  if (/^~/.test(p)) return false;
  // Git Bash spelling of a Windows path
  const native = process.platform === "win32" ? p.replace(/^\/([a-z])(?=\/|$)/i, "$1:") : p;
  const rel = path.relative(path.resolve(root), path.resolve(root, native));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** commands that only read, or only build and test */
const SAFE = new Set(
  (
    "ls dir cat type head tail less more wc echo printf pwd cd true false test [ which where whoami date uname hostname sort uniq cut tr diff cmp file stat du df tree basename dirname realpath " +
    "grep egrep fgrep rg jq sleep seq touch mkdir md cp copy mv move sed awk find tsc eslint prettier vitest jest mocha vite rollup esbuild webpack turbo tsx ts-node node deno bun python python3 py pytest mypy ruff black " +
    "npm pnpm yarn npx pip pip3 uv poetry go cargo rustc make cmake mvn gradle gradlew ./gradlew dotnet javac java ruby bundle rake php composer git " +
    "get-childitem gci get-content gc get-item get-location gl set-location sl select-string sls select-object select where-object sort-object measure-object format-table format-list out-string out-null test-path resolve-path join-path split-path write-output write-host new-item ni set-content add-content out-file copy-item move-item compare-object convertfrom-json convertto-json get-command get-date"
  ).split(" "),
);
const GIT_SAFE = new Set("status diff log show branch add commit stash fetch blame rev-parse ls-files ls-tree describe tag remote switch init shortlog grep config merge-base cat-file".split(" "));

const DANGER: RegExp[] = [
  /\b(rm|rmdir|rd|del|erase|unlink|shred|remove-item|ri|rimraf|clear-content)\b/i,
  /\b(sudo|su|doas|runas|chmod|chown|icacls|takeown|kill|pkill|killall|taskkill|stop-process|shutdown|reboot|mkfs|diskpart|dd|reg|schtasks|crontab|systemctl|sc)\s/i,
  /\b(invoke-expression|iex|eval|start-process|invoke-webrequest|iwr|invoke-restmethod|irm)\b/i,
  /\b(npm|pnpm|yarn|bun|cargo|poetry|uv|composer|gem|dotnet\s+nuget)\s+(run\s+)?(publish|unpublish|login|logout|adduser|token|owner|deprecate|push)\b/i,
  /\s(-g|--global|--location=global|--system|--user)\b/i,
  // inline code and find actions that change or delete
  /\b(rmSync|unlinkSync|rmdirSync|rmtree|os\.remove|os\.unlink|os\.system|subprocess|child_process|execSync|unlink\(|\.rmdir\()/,
  /\s-(delete|exec|execdir|ok)\b/i,
  /\b(drop|truncate)\s+(table|database|schema)\b/i,
  /(^|[\s"'=:/\\])(\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.git-credentials|id_rsa|id_ed25519|credentials\.json)\b/i,
  // git: anything that rewrites, throws away or publishes
  /\bgit\b.*\b(push|reset|clean|restore|rebase|filter-branch|gc|reflog|update-ref)\b/i,
  /\bgit\b.*(\s--force\b|\s-D\b|\s--hard\b|\s--delete\b|\s-d\b|\s--amend\b|\s--no-verify\b)/,
  /\bgit\s+stash\s+(drop|clear)\b/i,
];

function splitCommand(cmd: string): { segments: string[]; nested: string[] } | null {
  const segments: string[] = [];
  const nested: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote !== "'" && (c === "`" || (c === "$" && cmd[i + 1] === "("))) {
      const start = c === "`" ? i + 1 : i + 2;
      let end = start;
      if (c === "`") end = cmd.indexOf("`", start);
      else for (let depth = 1; end < cmd.length; end++) if ((cmd[end] === "(" && ++depth) || (cmd[end] === ")" && --depth === 0)) if (cmd[end] === ")" && depth === 0) break;
      if (end < 0 || end >= cmd.length) return null;
      nested.push(cmd.slice(start, end));
      cur += "_";
      i = end;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === ";" || c === "\n" || c === "|" || (c === "&" && cmd[i - 1] !== ">" && cmd[i + 1] !== ">")) {
      segments.push(cur);
      cur = "";
      if (cmd[i + 1] === c) i++;
    } else cur += c;
  }
  if (quote) return null;
  segments.push(cur);
  return { segments: segments.map((s) => s.trim()).filter(Boolean), nested };
}

export function isLowRiskCommand(command: string, root: string, depth = 0): boolean {
  const cmd = command.replace(/\r/g, "").trim();
  if (!cmd || depth > 3 || cmd.length > 4000 || DANGER.some((re) => re.test(cmd))) return false;
  // unwrap `bash -lc "…"` / `powershell -Command "…"`
  const wrapped = /^"?[^\s"]*\b(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?"?\s+(?:-[A-Za-z]+\s+)*?-(?:l?c|Command)\s+(['"])([\s\S]*)\1$/i.exec(cmd);
  if (wrapped) return isLowRiskCommand(wrapped[2]!, root, depth + 1);

  const parts = splitCommand(cmd);
  if (!parts) return false;
  if (!parts.nested.every((n) => isLowRiskCommand(n, root, depth + 1))) return false;
  return parts.segments.every((segment) => {
    const words = (segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0]!)) words.shift();
    if (!words.length) return true;
    const name = words[0]!.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");
    if (!SAFE.has(name)) return false;
    if (name === "git") {
      const sub = words.slice(1).find((w) => !w.startsWith("-"));
      const branchSwitch = sub === "checkout" && /\scheckout\s+-b\s/.test(segment);
      if (!sub || (!GIT_SAFE.has(sub) && !branchSwitch)) return false;
    }
    // every path it mentions has to stay in the project
    return words.slice(1).every((w) => {
      const p = w.replace(/^\d*>{1,2}&?|^<|^--?[\w-]+=/g, "");
      if (!p || /^(\/dev\/null|nul|\$null|&?\d)$/i.test(p)) return true;
      if (/^https?:\/\//.test(p)) return true;
      const looksOutside = /^(~|\/|[A-Za-z]:[\\/]|\\\\|%|\$(home|env)\b)/i.test(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p);
      if (!looksOutside) return true;
      // `sed /re/`, `findstr /s`, `dir /b` are not paths
      if (/^\/[a-z]{1,2}$/i.test(p) && /^(dir|type|copy|move|where)$/.test(name)) return true;
      return !/^(\\\\|%|\$)/.test(p) && insideProject(p, root);
    });
  });
}

/** added to the system prompt while the chat is in plan mode */
export function planModePrompt(team: boolean): string {
  return [
    "# Plan mode is on",
    "The user wants to see a plan before anything changes. Look around with read-only tools as much as you need, but do not edit files, do not run commands that change anything, and do not say that you lack permission: switching out of plan mode is the user's step.",
    "- When the user asks for work, finish your message with the plan under a heading `## Kế hoạch` (or `## Plan` if they write English): which files you will change and how, in what order, and how you will check the result. Name open decisions and your recommendation. Keep it as short as the job allows.",
    "- When the user only chats or asks a question, just answer; no plan and no heading.",
    team
      ? "- This is a group: agree on the plan together, and one of you writes it down with that heading once; the others only add what is missing. Nobody takes or hands out tasks yet, the board is closed until the user approves the plan."
      : "- The user approves the plan with a button or tells you what to change. Don't ask \"shall I start?\".",
  ].join("\n");
}
