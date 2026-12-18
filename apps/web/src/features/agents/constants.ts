import type { AgentRole, AgentRun, PermissionMode, ProviderAccount, RunStatus, ConnStatus } from "@hipide/shared";

export const ROLES: Array<{ value: AgentRole; label: string; hint: string }> = [
  { value: "orchestrator", label: "Orchestrator", hint: "Lead: plans, splits work, delegates and reviews" },
  { value: "planner", label: "Planner", hint: "Breaks problems down into steps / specs" },
  { value: "coder", label: "Coder", hint: "Implements features and fixes" },
  { value: "reviewer", label: "Reviewer", hint: "Reviews diffs, finds bugs" },
  { value: "tester", label: "Tester", hint: "Writes and runs tests" },
  { value: "researcher", label: "Researcher", hint: "Reads docs, links, Drive files, the web" },
  { value: "designer", label: "Designer", hint: "UI / UX, styling, copy" },
  { value: "custom", label: "Custom", hint: "Anything else" },
];

export const roleLabel = (r: AgentRole) => ROLES.find((x) => x.value === r)?.label ?? r;

export const PERMISSIONS: Array<{ value: PermissionMode; label: string; desc: string; tone: "default" | "ok" | "warn" | "err" | "accent" }> = [
  { value: "read-only", label: "Read-only", desc: "Can read files, search and browse. Never writes files or runs commands.", tone: "default" },
  { value: "ask", label: "Ask", desc: "Asks you before every file edit or shell command.", tone: "accent" },
  { value: "auto-edit", label: "Auto-edit", desc: "Edits files freely inside the project; asks before running shell commands.", tone: "warn" },
  { value: "full-auto", label: "Full-auto", desc: "Edits files and runs commands without asking. Use with care.", tone: "err" },
];

export const permissionInfo = (p: PermissionMode) => PERMISSIONS.find((x) => x.value === p) ?? PERMISSIONS[1];

export const TOOL_GROUPS: Array<{ id: string; label: string; tools: string[] }> = [
  { id: "files", label: "Files", tools: ["read_file", "write_file", "edit_file", "list_dir", "glob", "grep"] },
  { id: "shell", label: "Shell & Git", tools: ["bash", "git_status", "git_diff"] },
  { id: "web", label: "Web & links", tools: ["read_link", "web_fetch", "web_search"] },
  { id: "google", label: "Google / GitHub", tools: ["gdrive_search", "gdrive_read", "github_read"] },
  {
    id: "team",
    label: "Team orchestration",
    tools: ["delegate_task", "message_agent", "list_agents", "list_tasks", "update_task", "report_to_user"],
  },
];

export const KNOWN_TOOLS = new Set(TOOL_GROUPS.flatMap((g) => g.tools));

export const TOOL_DESCRIPTIONS: Record<string, string> = {
  read_file: "Read a file",
  write_file: "Create / overwrite a file",
  edit_file: "Search & replace edit",
  list_dir: "List a directory",
  glob: "Find files by pattern",
  grep: "Search file contents",
  bash: "Run shell commands",
  git_status: "Git status",
  git_diff: "Git diff",
  read_link: "Read any pasted link via connectors",
  web_fetch: "Fetch a web page",
  web_search: "Search the web",
  gdrive_search: "Search Google Drive",
  gdrive_read: "Read Drive / Docs / Sheets / Slides",
  github_read: "Read GitHub repos, issues, PRs",
  delegate_task: "Create & assign tasks to teammates",
  message_agent: "Message another agent",
  list_agents: "See the team",
  list_tasks: "See the task board",
  update_task: "Update task status / result",
  report_to_user: "Post a message to you",
};

export const AVATARS = [
  "🤖", "🧠", "🦾", "👾", "🛠️", "🧪", "🔍", "🧭", "🎨", "📐", "📝", "🚀",
  "⚡", "🔥", "🌊", "🌱", "🐙", "🦊", "🐼", "🦉", "🐝", "🦄", "🐳", "🐲",
  "👑", "🎯", "🧩", "🔧", "📦", "🛡️", "💡", "📚", "🕵️", "🧙", "👷", "🧑‍💻",
];

export const COLORS = [
  "#7c5cff", "#22d3ee", "#22c55e", "#f59e0b", "#ef4444", "#ec4899",
  "#3b82f6", "#14b8a6", "#a855f7", "#f97316", "#84cc16", "#64748b",
];

export const STATUS_TONE: Record<ConnStatus, "ok" | "warn" | "err" | "default"> = {
  connected: "ok",
  disconnected: "warn",
  error: "err",
  unknown: "default",
};

export function accountLabel(a: ProviderAccount) {
  return a.email ? `${a.label} · ${a.email}` : a.label;
}

export const ACTIVE_RUN: RunStatus[] = ["queued", "running", "waiting-approval"];
export const isActiveRun = (r: AgentRun) => ACTIVE_RUN.includes(r.status);

export function formatElapsed(ms: number) {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

export function formatTokens(n: number) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function errMsg(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}
