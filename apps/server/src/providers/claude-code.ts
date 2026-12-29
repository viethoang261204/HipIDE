/**
 * "claude-code" provider: use the user's own Claude Pro/Max subscription through the logged-in Claude Code CLI
 * (@anthropic-ai/claude-agent-sdk). Self-executes tools; HipIDE host tools are attached as the `hipide` MCP server.
 *
 * Multi-account: account.options.configDir = CLAUDE_CONFIG_DIR ("" / "default" = the normal ~/.claude login).
 * New logins get <dataDir>/accounts/<id>/claude.
 *
 * CLI commands used: `claude auth status --json` (login state + email, exit 1 when logged out) and
 * `claude auth login --claudeai [--email <e>]` (interactive OAuth login, prints the authorize URL and
 * "Paste code here if prompted >").
 */
import type { LimitWindow, ModelInfo, ToolCallStatus } from "@hipide/shared";
import {
  query,
  type CanUseTool,
  type McpServerConfig,
  type Options as SdkOptions,
  type PermissionMode as SdkPermissionMode,
  type PermissionResult,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { AppContext } from "../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, ProviderMessage, RunInput } from "./types.ts";
import { createClaudeLoginManager } from "./claude-code/login.ts";
import { accountOptions, authStatus, claudeEnv, hasCredentialFile, truncate } from "./claude-code/shared.ts";

const MAX_TOOL_OUTPUT = 20_000;
const MAX_HISTORY_CHARS = 120_000;

const MODELS: ModelInfo[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", supportsTools: true, supportsVision: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", supportsTools: true, supportsVision: true },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", supportsTools: true, supportsVision: true },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", supportsTools: true, supportsVision: true },
  { id: "opus", label: "Opus (latest alias)", supportsTools: true, supportsVision: true },
  { id: "sonnet", label: "Sonnet (latest alias)", supportsTools: true, supportsVision: true },
  { id: "haiku", label: "Haiku (latest alias)", supportsTools: true, supportsVision: true },
  { id: "default", label: "Default (account setting)", supportsTools: true, supportsVision: true },
];

const PERMISSION_MAP: Record<RunInput["permissionMode"], SdkPermissionMode> = {
  "read-only": "plan",
  ask: "default",
  "auto-edit": "acceptEdits",
  "full-auto": "bypassPermissions",
};

/** Claude Code tools that never modify anything. */
const READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "TodoWrite", "Task", "Agent", "ToolSearch", "BashOutput", "ListMcpResourcesTool", "ReadMcpResourceTool"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

export function createClaudeCodeProvider(ctx: AppContext): Provider {
  const login = createClaudeLoginManager(ctx);

  return {
    info: {
      kind: "claude-code",
      displayName: "Claude Code (Pro/Max)",
      authModes: ["account"],
      description: "Dùng gói Claude Pro/Max của bạn qua Claude Code CLI đã đăng nhập. Hỗ trợ nhiều tài khoản (mỗi tài khoản một CLAUDE_CONFIG_DIR).",
      selfExecutesTools: true,
      supportsLogin: true,
    },

    async listModels() {
      return MODELS.map((m) => ({ ...m }));
    },

    async test(account) {
      const options = accountOptions(account);
      try {
        const st = await authStatus(options);
        if (!st.loggedIn) {
          return { ok: false, message: "Chưa đăng nhập Claude Code cho tài khoản này (not logged in). Hãy đăng nhập lại." };
        }
        const parts = [st.subscriptionType && `plan: ${st.subscriptionType}`, st.authMethod && `auth: ${st.authMethod}`].filter(Boolean);
        return { ok: true, email: st.email, message: parts.length ? parts.join(" · ") : "Logged in" };
      } catch (e) {
        // CLI missing or output unparseable → ask the SDK's bundled Claude Code (no model call).
        try {
          const info = await sdkAccountInfo(account);
          if (info.email || info.tokenSource || hasCredentialFile(options)) {
            return { ok: true, email: info.email, message: info.subscriptionType ? `plan: ${info.subscriptionType}` : "Logged in (via SDK)" };
          }
          return { ok: false, message: "Chưa đăng nhập Claude Code (not logged in)." };
        } catch (e2) {
          return { ok: false, message: `${(e as Error).message}; SDK: ${(e2 as Error).message}`.slice(0, 600) };
        }
      }
    },

    startLogin(opts, onUpdate) {
      return login.start(opts, onUpdate);
    },

    submitLoginCode(loginId, code) {
      return login.submitCode(loginId, code);
    },

    limits: claudeLimits,

    async run(input, onEvent) {
      await runClaudeCode(ctx, input, onEvent, true);
    },
  };
}

/** Ask Claude Code for the logged-in account without sending any prompt to the model. */
const sdkAccountInfo = (account: AccountWithSecret): Promise<{ email?: string; subscriptionType?: string; tokenSource?: string }> => askSdk(account, (q) => q.accountInfo());

/** 5-hour and weekly windows, the same numbers as Claude Code's /usage */
async function claudeLimits(account: AccountWithSecret): Promise<{ plan?: string; windows: LimitWindow[] } | null> {
  const res = await askSdk(account, (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
  const plan = res.subscription_type ?? undefined;
  if (!res.rate_limits) return plan ? { plan, windows: [] } : null;
  const windows: LimitWindow[] = [];
  for (const [id, label] of CLAUDE_WINDOWS) {
    const w = (res.rate_limits as Record<string, { utilization?: number | null; resets_at?: string | null } | null | undefined>)[id];
    if (!w || w.utilization == null) continue;
    const resetsAt = w.resets_at ? Date.parse(w.resets_at) : NaN;
    windows.push({ id, label, usedPercent: w.utilization, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) });
  }
  return { plan, windows };
}
const CLAUDE_WINDOWS: Array<[string, string]> = [
  ["five_hour", "5 giờ"],
  ["seven_day", "Tuần"],
  ["seven_day_opus", "Tuần · Opus"],
  ["seven_day_sonnet", "Tuần · Sonnet"],
];

async function askSdk<T>(account: AccountWithSecret, ask: (q: ReturnType<typeof query>) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  async function* never(): AsyncGenerator<SDKUserMessage> {
    await hold;
  }
  const opts = accountOptions(account);
  const q = query({
    prompt: never(),
    options: {
      abortController: ac,
      env: claudeEnv(opts),
      maxTurns: 1,
      settingSources: [],
      ...(opts.binPath ? { pathToClaudeCodeExecutable: opts.binPath } : {}),
    },
  });
  const timer = setTimeout(() => ac.abort(), 30_000);
  try {
    return await ask(q);
  } finally {
    clearTimeout(timer);
    release();
    try {
      q.close();
    } catch {
      /* ignore */
    }
    ac.abort();
  }
}

// ───────────────────────── run ─────────────────────────

function blocksToText(blocks: ProviderBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") out.push(b.text);
    else if (b.type === "image") out.push("[image]");
    else if (b.type === "tool_use") out.push(`[tool call ${b.name}: ${safeJson(b.input, 500)}]`);
    else if (b.type === "tool_result") out.push(`[tool result: ${b.content.slice(0, 1000)}]`);
  }
  return out.join("\n");
}

function safeJson(v: unknown, max = 2000): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return String(v);
  }
}

/** Build the user turn: trailing user messages (+ a transcript of earlier history when there is no session to resume). */
function buildPrompt(history: ProviderMessage[], resuming: boolean): Array<{ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } }> {
  let start = history.length;
  while (start > 0 && history[start - 1].role === "user") start--;
  const trailing = history.slice(start);
  const earlier = history.slice(0, start);

  const content: Array<{ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } }> = [];
  if (!resuming && earlier.length) {
    let transcript = earlier.map((m) => `### ${m.role === "user" ? "User" : "Assistant"}\n${blocksToText(m.content)}`).join("\n\n");
    if (transcript.length > MAX_HISTORY_CHARS) transcript = "…(earlier messages omitted)…\n" + transcript.slice(-MAX_HISTORY_CHARS);
    content.push({ type: "text", text: `<conversation_history>\n${transcript}\n</conversation_history>\n\nContinue the conversation. The latest message follows.` });
  }
  for (const m of trailing) {
    for (const b of m.content) {
      if (b.type === "text" && b.text.trim()) content.push({ type: "text", text: b.text });
      else if (b.type === "image") content.push({ type: "image", source: { type: "base64", media_type: b.mime, data: b.dataBase64 } });
      else if (b.type === "tool_result") content.push({ type: "text", text: `[tool result${b.isError ? " (error)" : ""}]\n${b.content}` });
    }
  }
  if (!content.some((c) => c.type === "text")) content.push({ type: "text", text: trailing.length ? "(see attached)" : "Continue." });
  return content;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (c?.type === "text") return String(c.text ?? "");
        if (c?.type === "image") return "[image]";
        return safeJson(c, 2000);
      })
      .join("\n");
  }
  if (content == null) return "";
  return safeJson(content, MAX_TOOL_OUTPUT);
}

function summarizeTool(tool: string, input: Record<string, unknown>, title?: string): string {
  if (title) return title;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  switch (tool) {
    case "Bash":
      return `Run: ${s(input.command).slice(0, 300)}`;
    case "Edit":
    case "MultiEdit":
      return `Edit ${s(input.file_path)}`;
    case "Write":
      return `Write ${s(input.file_path)}`;
    case "NotebookEdit":
      return `Edit notebook ${s(input.notebook_path)}`;
    case "WebFetch":
      return `Fetch ${s(input.url)}`;
    case "ExitPlanMode":
      return "Exit plan mode and start making changes";
    default:
      return `${tool} ${safeJson(input, 200)}`;
  }
}

function mcpServersFor(input: RunInput): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const s of input.extraMcpServers ?? []) {
    const name = s.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    const c = s.config as Record<string, any>;
    if (typeof c.command === "string" && c.command) {
      servers[name] = {
        type: "stdio",
        command: c.command,
        args: Array.isArray(c.args) ? c.args.map(String) : [],
        ...(c.env && typeof c.env === "object" ? { env: Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, String(v)])) } : {}),
      };
    } else if (typeof c.url === "string" && c.url) {
      const headers = c.headers && typeof c.headers === "object" ? Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k, String(v)])) : undefined;
      servers[name] = c.type === "sse" ? { type: "sse", url: c.url, ...(headers ? { headers } : {}) } : { type: "http", url: c.url, ...(headers ? { headers } : {}) };
    }
  }
  if (input.hostMcp?.url) servers[input.hostMcp.name || "hipide"] = { type: "http", url: input.hostMcp.url };
  return servers;
}

async function runClaudeCode(ctx: AppContext, input: RunInput, onEvent: (e: ProviderEvent) => void, allowResumeRetry: boolean): Promise<void> {
  const opts = accountOptions(input.account);
  const resume = input.sessionKey || undefined;
  const hostName = input.hostMcp?.name || "hipide";
  const sdkMode = PERMISSION_MAP[input.permissionMode] ?? "default";

  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (input.signal.aborted) ac.abort();
  else input.signal.addEventListener("abort", onAbort, { once: true });

  // keep the input stream open until the turn's result so control requests (permissions) keep flowing
  let releaseInput!: () => void;
  const inputDone = new Promise<void>((r) => (releaseInput = r));
  ac.signal.addEventListener("abort", () => releaseInput(), { once: true });
  const promptContent = buildPrompt(input.history, !!resume);
  async function* promptStream(): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", message: { role: "user", content: promptContent as any }, parent_tool_use_id: null } as SDKUserMessage;
    await inputDone;
  }

  const tools = new Map<string, { name: string; input: unknown }>();
  const denied = new Set<string>();
  const streamedMsgIds = new Set<string>();
  let currentStreamMsgId: string | null = null;
  let emittedAnything = false;
  let finished = false;
  let stderrTail = "";

  const emit = (e: ProviderEvent) => {
    if (e.type === "text_delta" || e.type === "thinking_delta" || e.type === "native_tool") emittedAnything = true;
    try {
      onEvent(e);
    } catch (err) {
      ctx.log.warn("[claude-code] onEvent threw", err);
    }
  };
  const toolEvent = (callId: string, status: ToolCallStatus, extra: { output?: string; isError?: boolean } = {}) => {
    const t = tools.get(callId);
    emit({ type: "native_tool", callId, name: t?.name ?? "tool", input: t?.input ?? {}, status, ...extra });
  };

  const canUseTool: CanUseTool = async (toolName, toolInput, o): Promise<PermissionResult> => {
    const callId = o.toolUseID;
    if (!tools.has(callId)) tools.set(callId, { name: toolName, input: toolInput });
    // HipIDE host tools enforce their own approvals inside the MCP bridge
    if (toolName.startsWith(`mcp__${hostName}__`)) return { behavior: "allow", updatedInput: toolInput, toolUseID: callId };
    if (toolName === "AskUserQuestion") {
      return { behavior: "deny", message: "No interactive question UI is available. Ask the user in your reply text (or with the report_to_user tool) instead.", toolUseID: callId };
    }
    if (input.permissionMode === "read-only" && !READ_ONLY_TOOLS.has(toolName)) {
      denied.add(callId);
      toolEvent(callId, "denied", { output: "Denied: agent is in read-only mode.", isError: true });
      return {
        behavior: "deny",
        message:
          toolName === "ExitPlanMode"
            ? "This agent is in read-only mode and cannot make changes. Present your plan/findings as your final answer instead."
            : "This agent is in read-only mode (HipIDE). Only read-only tools are allowed.",
        toolUseID: callId,
      };
    }
    if (input.permissionMode === "full-auto" || READ_ONLY_TOOLS.has(toolName) || (input.permissionMode === "auto-edit" && EDIT_TOOLS.has(toolName))) {
      return { behavior: "allow", updatedInput: toolInput, toolUseID: callId };
    }
    if (!input.requestApproval) {
      return { behavior: "allow", updatedInput: toolInput, toolUseID: callId };
    }
    toolEvent(callId, "awaiting-approval");
    let decision: "allow" | "deny";
    try {
      decision = await input.requestApproval({ callId, tool: toolName, input: toolInput, summary: summarizeTool(toolName, toolInput, o.title) });
    } catch (e) {
      ctx.log.warn("[claude-code] requestApproval failed", e);
      decision = "deny";
    }
    if (o.signal.aborted || ac.signal.aborted) return { behavior: "deny", message: "Cancelled.", interrupt: true, toolUseID: callId };
    if (decision === "allow") {
      toolEvent(callId, "running");
      return { behavior: "allow", updatedInput: toolInput, toolUseID: callId };
    }
    denied.add(callId);
    toolEvent(callId, "denied", { output: "Người dùng đã từ chối (denied by user).", isError: true });
    return { behavior: "deny", message: "The user denied this action. Do not retry it; ask or choose another approach.", toolUseID: callId };
  };

  const options: SdkOptions = {
    abortController: ac,
    cwd: input.cwd,
    env: claudeEnv(opts, { CLAUDE_AGENT_SDK_CLIENT_APP: `hipide/${ctx.config.version}` }),
    systemPrompt: input.system?.trim() ? { type: "preset", preset: "claude_code", append: input.system } : { type: "preset", preset: "claude_code" },
    includePartialMessages: true,
    permissionMode: sdkMode,
    ...(sdkMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    canUseTool,
    mcpServers: mcpServersFor(input),
    allowedTools: input.hostMcp?.url ? [`mcp__${hostName}`] : [],
    disallowedTools: ["AskUserQuestion"],
    stderr: (d: string) => {
      stderrTail = (stderrTail + d).slice(-4000);
    },
    ...(input.model && input.model !== "default" ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(resume ? { resume } : {}),
    ...(opts.binPath ? { pathToClaudeCodeExecutable: opts.binPath } : {}),
  };

  const finish = (stopReason: Extract<ProviderEvent, { type: "done" }>["stopReason"]) => {
    if (finished) return;
    finished = true;
    releaseInput();
    // close running tools that never got a result
    for (const [id] of tools) if (!seenResult.has(id) && !denied.has(id) && startedTools.has(id)) toolEvent(id, stopReason === "cancelled" ? "error" : "done", stopReason === "cancelled" ? { output: "Cancelled", isError: true } : {});
    emit({ type: "done", stopReason });
  };
  const seenResult = new Set<string>();
  const startedTools = new Set<string>();

  let q: ReturnType<typeof query> | null = null;
  let resumeFailed = false;
  try {
    q = query({ prompt: promptStream(), options });
    for await (const msg of q as AsyncIterable<SDKMessage>) {
      if (ac.signal.aborted) break;
      const m = msg as any;
      switch (m.type) {
        case "system": {
          if (m.subtype === "init") {
            if (m.session_id) emit({ type: "session", sessionKey: m.session_id });
            const failed = (m.mcp_servers ?? []).filter((s: any) => s.status === "failed");
            if (failed.length) emit({ type: "activity", text: `MCP: ${failed.map((s: any) => `${s.name} (${s.status})`).join(", ")}` });
          } else if (m.subtype === "status" && m.status === "compacting") {
            emit({ type: "activity", text: "Compacting conversation…" });
          } else if (m.subtype === "api_retry") {
            emit({ type: "activity", text: "API retry…" });
          }
          break;
        }
        case "stream_event": {
          if (m.parent_tool_use_id) break; // subagent internals
          const ev = m.event;
          if (ev?.type === "message_start") {
            currentStreamMsgId = ev.message?.id ?? null;
            if (currentStreamMsgId) streamedMsgIds.add(currentStreamMsgId);
          } else if (ev?.type === "content_block_delta") {
            const d = ev.delta;
            if (d?.type === "text_delta" && d.text) emit({ type: "text_delta", text: d.text });
            else if (d?.type === "thinking_delta" && d.thinking) emit({ type: "thinking_delta", text: d.thinking });
          }
          break;
        }
        case "assistant": {
          const message = m.message;
          if (m.error === "authentication_failed") {
            emit({ type: "error", message: "Claude Code chưa đăng nhập hoặc phiên đã hết hạn cho tài khoản này. Hãy đăng nhập lại trong Settings → Accounts." });
          }
          const streamed = message?.id && streamedMsgIds.has(message.id);
          for (const block of message?.content ?? []) {
            if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use") {
              if (m.parent_tool_use_id) {
                emit({ type: "activity", text: `subagent → ${block.name}` });
                continue;
              }
              tools.set(block.id, { name: block.name, input: block.input });
              if (!startedTools.has(block.id)) {
                startedTools.add(block.id);
                toolEvent(block.id, "running");
              }
            } else if (!m.parent_tool_use_id && !streamed) {
              if (block.type === "text" && block.text) emit({ type: "text_delta", text: block.text });
              else if (block.type === "thinking" && block.thinking) emit({ type: "thinking_delta", text: block.thinking });
            }
          }
          break;
        }
        case "user": {
          if (m.parent_tool_use_id) break;
          const content = m.message?.content;
          if (!Array.isArray(content)) break;
          for (const block of content) {
            if (block?.type !== "tool_result") continue;
            const id = block.tool_use_id as string;
            if (seenResult.has(id)) continue;
            seenResult.add(id);
            const text = truncate(toolResultText(block.content), MAX_TOOL_OUTPUT);
            if (denied.has(id)) toolEvent(id, "denied", { output: text, isError: true });
            else toolEvent(id, block.is_error ? "error" : "done", { output: text, isError: !!block.is_error });
          }
          break;
        }
        case "tool_progress": {
          if (!m.parent_tool_use_id && m.tool_name) emit({ type: "activity", text: `${m.tool_name} (${Math.round(m.elapsed_time_seconds ?? 0)}s)` });
          break;
        }
        case "auth_status": {
          if (m.error) emit({ type: "activity", text: `auth: ${m.error}` });
          break;
        }
        case "result": {
          const u = m.usage ?? {};
          emit({
            type: "usage",
            usage: {
              inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
              outputTokens: u.output_tokens ?? 0,
              cachedTokens: u.cache_read_input_tokens ?? 0,
              ...(typeof m.total_cost_usd === "number" ? { costUsd: m.total_cost_usd } : {}),
            },
          });
          if (m.session_id) emit({ type: "session", sessionKey: m.session_id });
          if (m.subtype === "success" && !m.is_error) {
            finish(m.stop_reason === "max_tokens" ? "max_tokens" : m.stop_reason === "refusal" ? "refusal" : "end_turn");
          } else {
            const errs: string[] = Array.isArray(m.errors) ? m.errors : [];
            if (resume && !emittedAnything && (m.startup_failure_reason === "resume_target_not_found" || errs.some((e) => /no conversation found|session.*not found/i.test(e)))) {
              resumeFailed = true;
              finished = true; // retried below without emitting done
              releaseInput();
              break;
            }
            let message = errs.join("\n") || (typeof m.result === "string" ? m.result : "") || m.subtype;
            if (m.subtype === "error_max_turns") message = "Đạt giới hạn số lượt (max turns).";
            if (/login|auth|credential|401/i.test(message)) message += " — hãy đăng nhập lại tài khoản Claude Code trong Settings → Accounts.";
            emit({ type: "error", message });
            finish(m.subtype === "error_max_turns" ? "max_tokens" : "error");
          }
          break;
        }
        default:
          break;
      }
      if (finished) break;
    }
  } catch (e) {
    if (ac.signal.aborted || input.signal.aborted) {
      finish("cancelled");
    } else {
      const msg = (e as Error)?.message ?? String(e);
      const tail = stderrTail.trim().split("\n").slice(-5).join("\n");
      emit({ type: "error", message: `Claude Code lỗi: ${msg}${tail ? `\n${tail}` : ""}` });
      finish("error");
    }
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    releaseInput();
    try {
      q?.close();
    } catch {
      /* ignore */
    }
  }

  if (resumeFailed && allowResumeRetry && !input.signal.aborted) {
    emit({ type: "activity", text: "Previous Claude Code session not found – starting a new session." });
    return runClaudeCode(ctx, { ...input, sessionKey: null }, onEvent, false);
  }
  if (!finished) finish(ac.signal.aborted || input.signal.aborted ? "cancelled" : "end_turn");
}
