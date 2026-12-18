import { createContext, useContext } from "react";
import type { AgentProfile, ID, ProviderAccount, Usage } from "@hipide/shared";

export interface ChatCtxValue {
  threadId: ID;
  projectId: ID | null;
}
export const ChatCtx = createContext<ChatCtxValue>({ threadId: "", projectId: null });
export const useChatCtx = () => useContext(ChatCtx);

export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay ? t : `${d.toLocaleDateString([], { day: "2-digit", month: "short" })} ${t}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function fmtUsage(u?: Usage): string | null {
  if (!u) return null;
  const parts = [`${fmtTokens(u.inputTokens)} in`, `${fmtTokens(u.outputTokens)} out`];
  if (u.costUsd != null) parts.push(`$${u.costUsd < 0.01 ? u.costUsd.toFixed(4) : u.costUsd.toFixed(3)}`);
  return parts.join(" · ");
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

export const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+[^\s<>"'`)\].,;:!?]/g;
export function detectUrls(text: string): string[] {
  return Array.from(new Set(text.match(URL_RE) ?? []));
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function isGoogleUrl(url: string): boolean {
  return /(^|\.)(docs|drive|sheets|slides)\.google\.com$/.test(hostOf(url));
}

/** something that looks like a relative/absolute file path with an extension */
export const PATH_RE = /^(?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,8}$/;
export function looksLikePath(s: string): boolean {
  return s.length < 200 && !/\s/.test(s) && !/^https?:/.test(s) && PATH_RE.test(s) && !/^\d+(\.\d+)+$/.test(s);
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function agentModel(agent: AgentProfile | undefined, accounts: ProviderAccount[]): string | null {
  if (!agent) return null;
  if (agent.model) return agent.model;
  const acc = accounts.find((a) => a.id === agent.accountId) ?? accounts.find((a) => a.status === "connected");
  return acc?.defaultModel ?? acc?.models[0]?.id ?? null;
}

export function shortModel(model: string): string {
  return model.replace(/^(anthropic|openai|google|models)\//, "").replace(/-\d{8}$/, "");
}

export const ROLE_LABEL: Record<string, string> = {
  orchestrator: "Lead",
  planner: "Planner",
  coder: "Coder",
  reviewer: "Reviewer",
  tester: "Tester",
  researcher: "Researcher",
  designer: "Designer",
  custom: "Agent",
};

// ───────────── tools ─────────────

export type ToolFamily = "read" | "edit" | "bash" | "grep" | "web" | "drive" | "delegate" | "mcp" | "git" | "todo" | "other";

export function baseToolName(tool: string): string {
  return tool.replace(/^mcp__hipide__/, "");
}

export function toolFamily(tool: string): ToolFamily {
  const t = baseToolName(tool);
  const l = t.toLowerCase();
  if (/^(read_file|list_dir|glob|read|ls|notebookread|view)$/.test(l)) return "read";
  if (/^(write_file|edit_file|edit|write|multiedit|notebookedit|apply_patch|str_replace_editor|create_file)$/.test(l)) return "edit";
  if (/^(bash|shell|exec|run_command|powershell|local_shell|bashoutput|killshell)$/.test(l)) return "bash";
  if (/^(grep|search|fs_search|codebase_search)$/.test(l)) return "grep";
  if (/^git_/.test(l)) return "git";
  if (/^gdrive_/.test(l)) return "drive";
  if (/^(read_link|web_fetch|web_search|webfetch|websearch|github_read|fetch)$/.test(l)) return "web";
  if (/^(delegate_task|message_agent|list_agents|list_tasks|update_task|report_to_user|task|agent)$/.test(l)) return "delegate";
  if (/^(todowrite|todo_write|update_plan)$/.test(l)) return "todo";
  if (l.startsWith("mcp__")) return "mcp";
  return "other";
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** one-line human summary of a tool call input */
export function toolSummary(tool: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const fam = toolFamily(tool);
  const cmd = i.command;
  const command = Array.isArray(cmd) ? cmd.join(" ") : str(cmd);
  const path = str(i.path) ?? str(i.file_path) ?? str(i.filePath) ?? str(i.notebook_path);
  switch (fam) {
    case "bash":
      return command ?? str(i.cmd) ?? "";
    case "read":
    case "edit":
      return path ?? str(i.pattern) ?? (fam === "edit" && typeof i.input === "string" ? i.input.split("\n")[0]! : "");
    case "grep":
      return [str(i.pattern) ?? str(i.query), str(i.glob) ?? str(i.path)].filter(Boolean).join("  in ");
    case "web":
    case "drive":
      return str(i.url) ?? str(i.query) ?? str(i.fileId) ?? str(i.id) ?? "";
    case "delegate": {
      const who = str(i.agent) ?? str(i.agentName) ?? str(i.to) ?? str(i.assignee) ?? str(i.subagent_type);
      const what = str(i.title) ?? str(i.description) ?? str(i.message) ?? str(i.text) ?? str(i.status);
      return [who && `→ ${who}`, what].filter(Boolean).join(": ");
    }
    case "git":
      return path ?? "";
    default: {
      const first = Object.values(i).find((v) => typeof v === "string") as string | undefined;
      return first ?? "";
    }
  }
}

export function prettyToolName(tool: string): string {
  const t = baseToolName(tool);
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(t);
  if (m) return `${m[1]} · ${m[2]}`;
  return t;
}

export function toPrettyJson(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export function agentLabel(a: AgentProfile | undefined): string {
  return a ? `${a.avatar} ${a.name}` : "Agent";
}
