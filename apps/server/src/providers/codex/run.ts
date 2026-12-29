/**
 * One HipIDE agent turn over `codex app-server` (JSON-RPC v2, verified with codex-cli 0.177):
 *
 *   thread/resume {threadId, cwd, model, approvalPolicy, sandbox, developerInstructions, config:{mcp_servers}}
 *     (or thread/start with the same fields when there is no session / the rollout is gone)
 *   turn/start {threadId, input:[{type:"text",text,text_elements:[]},{type:"localImage",path}], cwd, model, effort,
 *               approvalPolicy, sandboxPolicy}
 *   ← item/started|completed (agentMessage, reasoning, commandExecution, fileChange, mcpToolCall, webSearch, …)
 *   ← item/agentMessage/delta, item/reasoning/summaryTextDelta|textDelta, item/commandExecution/outputDelta
 *   ← thread/tokenUsage/updated {tokenUsage:{last,total}}   (per model call; summed over the turn)
 *   ← server requests item/commandExecution/requestApproval, item/fileChange/requestApproval,
 *     item/permissions/requestApproval, mcpServer/elicitation/request → input.requestApproval
 *   ← turn/completed {turn:{status: completed|interrupted|failed, error}}
 *   abort → turn/interrupt {threadId, turnId}
 *   finally thread/unsubscribe – unloads the thread so the next run's resume applies a fresh config
 *   (the HipIDE MCP URL is token-scoped per run; resuming a still-loaded thread keeps its old MCP clients).
 */
import type { ToolCallStatus } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import type { ProviderEvent, RunInput } from "../types.ts";
import type { Lease } from "./pool.ts";
import { CodexRpcError, type Notification, type ServerRequest } from "./rpc.ts";
import { buildPrompt, mcpServersConfig } from "./prompt.ts";
import { accountOptions, parseModel, safeJson, truncate } from "./shared.ts";

const MAX_TOOL_OUTPUT = 20_000;
const OUTPUT_THROTTLE_MS = 300;
const INTERRUPT_GRACE_MS = 10_000;

type StopReason = Extract<ProviderEvent, { type: "done" }>["stopReason"];

export interface CodexPolicy {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
}

/**
 * HipIDE permission mode → Codex sandbox + approval policy.
 *   read-only : read-only sandbox, never ask (writes simply fail and the model is told so)
 *   ask       : read-only sandbox, on-request → every write / escalation becomes a HipIDE approval
 *   auto-edit : workspace-write sandbox, on-request → edits in the project are free, escalations ask
 *   full-auto : danger-full-access, never ask
 */
export function policyFor(mode: RunInput["permissionMode"]): CodexPolicy {
  switch (mode) {
    case "read-only":
      return { sandbox: "read-only", approvalPolicy: "never" };
    case "auto-edit":
      return { sandbox: "workspace-write", approvalPolicy: "on-request" };
    case "full-auto":
      return { sandbox: "danger-full-access", approvalPolicy: "never" };
    case "ask":
    default:
      return { sandbox: "read-only", approvalPolicy: "on-request" };
  }
}

/** the model sees "read-only sandbox" and would give up instead of asking, so tell it that asking is the way */
function accessNote(mode: RunInput["permissionMode"]): string {
  if (mode === "read-only") return "";
  if (mode === "full-auto") return "You have full access. Nothing you run needs approval.";
  const start = mode === "auto-edit" ? "You can edit files in the project freely." : "You can edit files and run commands here: the user approves each one.";
  return `${start} When the sandbox blocks something the task needs, request approval for it (escalated permissions) and go on once it is granted. An approved command really runs, so trust its result. Do not answer that you only have read access.`;
}

function sandboxPolicyObject(sandbox: CodexPolicy["sandbox"], cwd: string): Record<string, unknown> {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandbox === "workspace-write") return { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  return { type: "readOnly", networkAccess: false };
}

/** `"C:\...\powershell.exe" -Command 'ls'` → `ls` for display. */
export function displayCommand(cmd: unknown): string {
  const s = Array.isArray(cmd) ? cmd.join(" ") : typeof cmd === "string" ? cmd : "";
  const m = /^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoProfile\s+)?-Command\s+(['"])([\s\S]*)\1\s*$/i.exec(s);
  if (m) return m[2].replace(/\\"/g, '"');
  const b = /^"?[^"]*?(?:bash|sh|zsh)(?:\.exe)?"?\s+-l?c\s+(['"])([\s\S]*)\1\s*$/i.exec(s);
  if (b) return b[2];
  return s;
}

function mcpResultText(result: any, error: any): string {
  if (error?.message) return String(error.message);
  if (!result) return "";
  const parts: string[] = [];
  for (const c of Array.isArray(result.content) ? result.content : []) {
    if (c?.type === "text") parts.push(String(c.text ?? ""));
    else if (c?.type === "image") parts.push("[image]");
    else if (c?.type === "resource") parts.push(String(c.resource?.text ?? c.resource?.uri ?? "[resource]"));
    else parts.push(safeJson(c, 2000));
  }
  if (!parts.length && result.structuredContent != null) parts.push(safeJson(result.structuredContent, MAX_TOOL_OUTPUT));
  return parts.join("\n");
}

function isMissingThreadError(e: unknown): boolean {
  const m = (e as Error)?.message ?? "";
  return /no rollout found|not found|unknown thread|does not exist|invalid thread/i.test(m);
}

export class MethodNotSupported extends Error {}

/**
 * Run one turn. Throws MethodNotSupported (before emitting anything) when the CLI's app-server lacks the v2
 * thread API, so the caller can fall back to `codex exec --json`.
 */
export async function runAppServerTurn(ctx: AppContext, lease: Lease, input: RunInput, onEvent: (e: ProviderEvent) => void): Promise<void> {
  const server = lease.server;
  const opts = accountOptions(input.account);
  const { model, effort: ownEffort } = parseModel(input.model, opts);
  const effort = input.effort ?? ownEffort;
  const policy = policyFor(input.permissionMode);
  const hostName = input.hostMcp?.name || "hipide";

  const threadParams: Record<string, unknown> = {
    cwd: input.cwd,
    approvalPolicy: policy.approvalPolicy,
    sandbox: policy.sandbox,
    config: { mcp_servers: mcpServersConfig(input) },
    ...(model ? { model } : {}),
    developerInstructions: [input.system?.trim(), accessNote(input.permissionMode)].filter(Boolean).join("\n\n"),
  };

  // ── state ──
  let finished = false;
  let emittedAnything = false;
  let threadId: string | null = null;
  let turnId: string | null = null;
  let interruptSent = false;
  let lastError: string | null = null;
  let lastErrorInfo: unknown = null;
  const usage = { input: 0, cached: 0, output: 0, seen: false };
  const tools = new Map<string, { name: string; input: unknown; output: string; status: ToolCallStatus; lastFlush: number; timer: NodeJS.Timeout | null }>();
  const textItems = new Set<string>();
  const reasoningItems = new Map<string, { summary: boolean; any: boolean }>();
  let lastTextItem: string | null = null;
  let resolveDone!: (r: StopReason) => void;
  const donePromise = new Promise<StopReason>((r) => (resolveDone = r));

  const emit = (e: ProviderEvent) => {
    if (e.type === "text_delta" || e.type === "thinking_delta" || e.type === "native_tool") emittedAnything = true;
    try {
      onEvent(e);
    } catch (err) {
      ctx.log.warn("[codex] onEvent threw", err);
    }
  };

  const toolEmit = (id: string, extra: { isError?: boolean; withOutput?: boolean } = {}) => {
    const t = tools.get(id);
    if (!t) return;
    if (t.timer) {
      clearTimeout(t.timer);
      t.timer = null;
    }
    t.lastFlush = Date.now();
    emit({
      type: "native_tool",
      callId: id,
      name: t.name,
      input: t.input,
      status: t.status,
      ...(extra.withOutput !== false && t.output ? { output: truncate(t.output, MAX_TOOL_OUTPUT) } : {}),
      ...(extra.isError != null ? { isError: extra.isError } : {}),
    });
  };
  const toolStart = (id: string, name: string, toolInput: unknown) => {
    const existing = tools.get(id);
    if (existing) {
      existing.name = name;
      existing.input = toolInput;
      if (existing.status === "pending") existing.status = "running";
    } else {
      tools.set(id, { name, input: toolInput, output: "", status: "running", lastFlush: 0, timer: null });
    }
    lastTextItem = null;
    toolEmit(id);
  };
  const toolOutputDelta = (id: string, delta: string) => {
    const t = tools.get(id);
    if (!t) return;
    t.output = (t.output + delta).slice(-MAX_TOOL_OUTPUT * 2);
    const wait = OUTPUT_THROTTLE_MS - (Date.now() - t.lastFlush);
    if (wait <= 0) toolEmit(id);
    else if (!t.timer) t.timer = setTimeout(() => toolEmit(id), wait);
  };
  const toolFinish = (id: string, status: ToolCallStatus, output: string | null, isError: boolean) => {
    const t = tools.get(id);
    if (!t) return;
    t.status = status;
    if (output != null) t.output = output;
    toolEmit(id, { isError });
  };

  const textDelta = (itemId: string, delta: string) => {
    if (!delta) return;
    if (lastTextItem && lastTextItem !== itemId) delta = "\n\n" + delta;
    lastTextItem = itemId;
    textItems.add(itemId);
    emit({ type: "text_delta", text: delta });
  };

  const finish = (reason: StopReason) => {
    if (finished) return;
    finished = true;
    for (const [id, t] of tools) {
      if (t.status === "running" || t.status === "pending" || t.status === "awaiting-approval") {
        t.status = reason === "end_turn" ? "done" : "error";
        toolEmit(id, reason === "end_turn" ? {} : { isError: true });
      }
    }
    if (usage.seen) emit({ type: "usage", usage: { inputTokens: usage.input, cachedTokens: usage.cached, outputTokens: usage.output } });
    resolveDone(reason);
  };

  // ── notifications ──
  const onItemStarted = (item: any) => {
    const id = String(item?.id ?? "");
    switch (item?.type) {
      case "commandExecution":
        toolStart(id, "shell", { command: displayCommand(item.command), cwd: item.cwd });
        break;
      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        toolStart(id, "apply_patch", { path: changes[0]?.path, changes: changes.map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind })) });
        break;
      }
      case "mcpToolCall":
        toolStart(id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {});
        break;
      case "dynamicToolCall":
        toolStart(id, String(item.tool ?? "tool"), item.arguments ?? {});
        break;
      case "webSearch":
        toolStart(id, "web_search", { query: item.query ?? "" });
        break;
      case "collabAgentToolCall":
        toolStart(id, "agent", { tool: item.tool, prompt: item.prompt ?? undefined, model: item.model ?? undefined });
        break;
      case "imageView":
        toolStart(id, "view", { path: item.path });
        break;
      case "contextCompaction":
        emit({ type: "activity", text: "Compacting context…" });
        break;
      case "enteredReviewMode":
        emit({ type: "activity", text: "Review mode…" });
        break;
      default:
        break;
    }
  };

  const onItemCompleted = (item: any) => {
    const id = String(item?.id ?? "");
    switch (item?.type) {
      case "agentMessage":
        if (!textItems.has(id) && typeof item.text === "string" && item.text) textDelta(id, item.text);
        break;
      case "reasoning": {
        const r = reasoningItems.get(id);
        if (!r?.any) {
          const text = (item.summary ?? []).join("\n\n") || (item.content ?? []).join("\n\n");
          if (text) emit({ type: "thinking_delta", text });
        }
        break;
      }
      case "plan":
        if (item.text) {
          tools.set(id, { name: "update_plan", input: { plan: item.text }, output: item.text, status: "done", lastFlush: 0, timer: null });
          toolEmit(id);
        }
        break;
      case "commandExecution": {
        if (!tools.has(id)) toolStart(id, "shell", { command: displayCommand(item.command), cwd: item.cwd });
        const t = tools.get(id)!;
        let out = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : t.output;
        if (typeof item.exitCode === "number" && item.exitCode !== 0) out = `${out}${out && !out.endsWith("\n") ? "\n" : ""}[exit code ${item.exitCode}]`;
        const st = item.status === "declined" ? "denied" : item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0) ? "error" : "done";
        toolFinish(id, st, out, st !== "done");
        break;
      }
      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        if (!tools.has(id)) toolStart(id, "apply_patch", { path: changes[0]?.path, changes: changes.map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind })) });
        const diff = changes.map((c: any) => (c.diff ? `--- ${c.path}\n${c.diff}` : `${c.kind?.type ?? "update"} ${c.path}`)).join("\n");
        const t = tools.get(id)!;
        const st = item.status === "declined" ? "denied" : item.status === "failed" ? "error" : "done";
        toolFinish(id, st, diff || t.output, st !== "done");
        break;
      }
      case "mcpToolCall": {
        if (!tools.has(id)) toolStart(id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {});
        const failed = item.status === "failed" || !!item.error;
        toolFinish(id, failed ? "error" : "done", mcpResultText(item.result, item.error), failed);
        break;
      }
      case "dynamicToolCall": {
        if (!tools.has(id)) toolStart(id, String(item.tool ?? "tool"), item.arguments ?? {});
        const text = (item.contentItems ?? []).map((c: any) => (c?.type === "inputText" ? c.text : `[${c?.type}]`)).join("\n");
        const failed = item.status === "failed" || item.success === false;
        toolFinish(id, failed ? "error" : "done", text, failed);
        break;
      }
      case "webSearch":
        if (!tools.has(id)) toolStart(id, "web_search", { query: item.query ?? "" });
        toolFinish(id, "done", item.query ? `Searched: ${item.query}` : "", false);
        break;
      case "collabAgentToolCall": {
        if (!tools.has(id)) toolStart(id, "agent", { tool: item.tool, prompt: item.prompt ?? undefined });
        const states = Object.entries(item.agentsStates ?? {}).map(([k, v]: [string, any]) => `${k}: ${v?.status ?? "?"}${v?.message ? ` – ${v.message}` : ""}`);
        const failed = item.status === "failed";
        toolFinish(id, failed ? "error" : "done", states.join("\n"), failed);
        break;
      }
      case "imageView":
        if (!tools.has(id)) toolStart(id, "view", { path: item.path });
        toolFinish(id, "done", null, false);
        break;
      default:
        break;
    }
  };

  const onNotification = (n: Notification) => {
    const p = n.params ?? {};
    // ignore other turns of the thread (e.g. a stale one)
    if (turnId && typeof p.turnId === "string" && p.turnId !== turnId && n.method !== "turn/started") return;
    switch (n.method) {
      case "turn/started":
        if (!turnId && p.turn?.id) {
          turnId = p.turn.id;
          if (input.signal.aborted) void interrupt();
        }
        break;
      case "item/started":
        onItemStarted(p.item);
        break;
      case "item/completed":
        onItemCompleted(p.item);
        break;
      case "item/agentMessage/delta":
        textDelta(String(p.itemId), String(p.delta ?? ""));
        break;
      case "item/reasoning/summaryTextDelta": {
        const r = reasoningItems.get(p.itemId) ?? { summary: false, any: false };
        r.summary = true;
        r.any = true;
        reasoningItems.set(p.itemId, r);
        if (p.delta) emit({ type: "thinking_delta", text: String(p.delta) });
        break;
      }
      case "item/reasoning/summaryPartAdded": {
        const r = reasoningItems.get(p.itemId);
        if (r?.any) emit({ type: "thinking_delta", text: "\n\n" });
        break;
      }
      case "item/reasoning/textDelta": {
        const r = reasoningItems.get(p.itemId) ?? { summary: false, any: false };
        if (r.summary) break;
        r.any = true;
        reasoningItems.set(p.itemId, r);
        if (p.delta) emit({ type: "thinking_delta", text: String(p.delta) });
        break;
      }
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        toolOutputDelta(String(p.itemId), String(p.delta ?? ""));
        break;
      case "item/mcpToolCall/progress":
        if (p.message) emit({ type: "activity", text: String(p.message).slice(0, 200) });
        break;
      case "thread/tokenUsage/updated": {
        const last = p.tokenUsage?.last;
        if (last) {
          usage.seen = true;
          usage.input += Number(last.inputTokens ?? 0);
          usage.cached += Number(last.cachedInputTokens ?? 0);
          usage.output += Number(last.outputTokens ?? 0);
        }
        break;
      }
      case "mcpServer/startupStatus/updated":
        if (p.status === "failed") emit({ type: "activity", text: `MCP ${p.name}: ${p.error ?? p.failureReason ?? "failed to start"}`.slice(0, 300) });
        break;
      case "model/rerouted":
        emit({ type: "activity", text: `Model rerouted: ${p.fromModel} → ${p.toModel}` });
        break;
      case "error": {
        const msg = [p.error?.message, p.error?.additionalDetails].filter(Boolean).join(" – ");
        if (p.willRetry) emit({ type: "activity", text: `Retrying… ${msg}`.slice(0, 300) });
        else {
          lastError = msg || "Codex error";
          lastErrorInfo = p.error?.codexErrorInfo ?? null;
        }
        break;
      }
      case "warning":
      case "guardianWarning":
        if (p.message) emit({ type: "activity", text: String(p.message).slice(0, 300) });
        break;
      case "thread/closed":
        if (!finished) {
          lastError = lastError ?? "Codex closed the thread unexpectedly.";
          finish("error");
        }
        break;
      case "turn/completed": {
        if (turnId && p.turn?.id && p.turn.id !== turnId) break;
        const turn = p.turn ?? {};
        if (turn.status === "interrupted") finish("cancelled");
        else if (turn.status === "failed") {
          const info = turn.error?.codexErrorInfo ?? lastErrorInfo;
          const msg = [turn.error?.message, turn.error?.additionalDetails].filter(Boolean).join(" – ") || lastError || "Codex turn failed.";
          emit({ type: "error", message: decorateError(msg, info) });
          finish(info === "contextWindowExceeded" ? "max_tokens" : typeof info === "string" && /Policy$/.test(info) ? "refusal" : "error");
        } else finish("end_turn");
        break;
      }
      default:
        break;
    }
  };

  // ── server → client requests (approvals) ──
  const ask = async (callId: string, tool: string, toolInput: unknown, summary: string): Promise<"allow" | "deny"> => {
    if (input.signal.aborted) return "deny";
    if (input.permissionMode === "full-auto") return "allow";
    if (!input.requestApproval) return "deny"; // nobody can answer: fail closed
    const t = tools.get(callId);
    if (t) {
      t.status = "awaiting-approval";
      toolEmit(callId);
    } else {
      tools.set(callId, { name: tool, input: toolInput, output: "", status: "awaiting-approval", lastFlush: 0, timer: null });
      toolEmit(callId);
    }
    let decision: "allow" | "deny";
    try {
      decision = await input.requestApproval({ callId, tool, input: toolInput, summary });
    } catch (e) {
      ctx.log.warn("[codex] requestApproval failed", e);
      decision = "deny";
    }
    if (input.signal.aborted) decision = "deny";
    const cur = tools.get(callId);
    if (cur) {
      cur.status = decision === "allow" ? "running" : "denied";
      if (decision === "deny") cur.output = "Người dùng đã từ chối (denied by user).";
      toolEmit(callId, decision === "deny" ? { isError: true } : {});
    }
    return decision;
  };

  const onRequest = async (req: ServerRequest): Promise<unknown> => {
    const p = req.params ?? {};
    switch (req.method) {
      case "item/commandExecution/requestApproval": {
        const id = String(p.itemId ?? p.approvalId ?? `approval-${req.id}`);
        const command = displayCommand(p.command ?? tools.get(id)?.input);
        const net = p.networkApprovalContext ? " (network access)" : "";
        const summary = `Run: ${command.slice(0, 300) || "(command)"}${net}${p.reason ? `\n${p.reason}` : ""}`;
        if (!tools.has(id)) tools.set(id, { name: "shell", input: { command, cwd: p.cwd }, output: "", status: "pending", lastFlush: 0, timer: null });
        const d = await ask(id, "shell", { command, cwd: p.cwd, reason: p.reason ?? undefined }, summary);
        return { decision: d === "allow" ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval": {
        const id = String(p.itemId ?? `approval-${req.id}`);
        const t = tools.get(id);
        const files = ((t?.input as any)?.changes ?? []).map((c: any) => c.path).filter(Boolean);
        const summary = `Edit ${files.length ? files.slice(0, 5).join(", ") + (files.length > 5 ? ` (+${files.length - 5})` : "") : "files"}${p.grantRoot ? ` – allow writes under ${p.grantRoot}` : ""}${p.reason ? `\n${p.reason}` : ""}`;
        const d = await ask(id, "apply_patch", t?.input ?? { grantRoot: p.grantRoot ?? undefined }, summary);
        return { decision: d === "allow" ? "accept" : "decline" };
      }
      case "item/permissions/requestApproval": {
        const id = String(p.itemId ?? `perm-${req.id}`);
        const perms = p.permissions ?? {};
        const parts: string[] = [];
        if (perms.network?.enabled) parts.push("network access");
        if (perms.fileSystem?.write?.length) parts.push(`write ${perms.fileSystem.write.join(", ")}`);
        if (perms.fileSystem?.read?.length) parts.push(`read ${perms.fileSystem.read.join(", ")}`);
        const d = await ask(id, "permissions", perms, `Grant extra permissions: ${parts.join("; ") || "sandbox escalation"}${p.reason ? `\n${p.reason}` : ""}`);
        if (d !== "allow") return { permissions: {}, scope: "turn" };
        const granted: Record<string, unknown> = {};
        if (perms.network) granted.network = perms.network;
        if (perms.fileSystem) granted.fileSystem = perms.fileSystem;
        return { permissions: granted, scope: "turn" };
      }
      case "mcpServer/elicitation/request": {
        if (p.mode === "url") return { action: "decline", content: null, _meta: null };
        // HipIDE host tools enforce their own approvals inside the MCP bridge
        if (p.serverName === hostName) return { action: "accept", content: {}, _meta: null };
        const props = p.requestedSchema?.properties;
        if (props && typeof props === "object" && Object.keys(props).length) return { action: "decline", content: null, _meta: null };
        const d = await ask(`elicit-${req.id}`, `mcp__${p.serverName}`, { message: p.message }, `${p.serverName}: ${String(p.message ?? "").slice(0, 400)}`);
        return { action: d === "allow" ? "accept" : "decline", content: d === "allow" ? {} : null, _meta: null };
      }
      case "item/tool/requestUserInput":
        return { answers: {} };
      case "item/tool/call":
        return { contentItems: [{ type: "inputText", text: "HipIDE does not provide dynamic tools." }], success: false };
      case "execCommandApproval": {
        const id = String(p.callId ?? `approval-${req.id}`);
        const command = displayCommand(p.command);
        const d = await ask(id, "shell", { command, cwd: p.cwd }, `Run: ${command.slice(0, 300)}${p.reason ? `\n${p.reason}` : ""}`);
        return { decision: d === "allow" ? "approved" : { denied: { rejection: "The user denied this action." } } };
      }
      case "applyPatchApproval": {
        const id = String(p.callId ?? `approval-${req.id}`);
        const files = Object.keys(p.fileChanges ?? {});
        const d = await ask(id, "apply_patch", { path: files[0], changes: files.map((f) => ({ path: f })) }, `Edit ${files.slice(0, 5).join(", ") || "files"}`);
        return { decision: d === "allow" ? "approved" : { denied: { rejection: "The user denied this change." } } };
      }
      default:
        throw new CodexRpcError(-32601, `HipIDE does not support ${req.method}`);
    }
  };

  const interrupt = async () => {
    if (interruptSent || finished || !threadId || !turnId) return;
    interruptSent = true;
    try {
      await server.request("turn/interrupt", { threadId, turnId }, 15_000);
    } catch (e) {
      ctx.log.debug(`[codex] turn/interrupt failed: ${(e as Error).message}`);
    }
    setTimeout(() => finish("cancelled"), INTERRUPT_GRACE_MS).unref?.();
  };
  const onAbort = () => {
    if (!turnId) return; // interrupt is sent as soon as the turn id is known
    void interrupt();
  };

  const sink = {
    onNotification,
    onRequest,
    onExit: (err: Error) => {
      if (finished) return;
      if (input.signal.aborted) finish("cancelled");
      else {
        emit({ type: "error", message: `Codex app-server dừng đột ngột: ${err.message}` });
        finish("error");
      }
    },
  };

  // ── thread ──
  let unsubscribe: (() => void) | null = null;
  const startThread = async (): Promise<string> => {
    let res: any;
    try {
      res = await server.request("thread/start", threadParams, 120_000);
    } catch (e) {
      if (e instanceof CodexRpcError && e.code === -32601) throw new MethodNotSupported(e.message);
      throw e;
    }
    const id = res?.thread?.id;
    if (!id) throw new Error("codex: thread/start returned no thread id");
    return id;
  };

  let resuming = false;
  const prompt = { current: null as ReturnType<typeof buildPrompt> | null };
  input.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (input.sessionKey && !lease.busy(input.sessionKey)) {
      unsubscribe = lease.subscribe(input.sessionKey, sink);
      try {
        await server.request("thread/resume", { threadId: input.sessionKey, excludeTurns: true, ...threadParams }, 120_000);
        threadId = input.sessionKey;
        resuming = true;
      } catch (e) {
        unsubscribe();
        unsubscribe = null;
        if (e instanceof CodexRpcError && e.code === -32601) throw new MethodNotSupported(e.message);
        if (input.signal.aborted) throw e;
        emit({
          type: "activity",
          text: isMissingThreadError(e) ? "Previous Codex session not found – starting a new session." : `Could not resume Codex session (${(e as Error).message}) – starting a new one.`,
        });
      }
    } else if (input.sessionKey) {
      emit({ type: "activity", text: "Codex session is busy in another run – starting a new session." });
    }
    if (!threadId) {
      threadId = await startThread();
      unsubscribe = lease.subscribe(threadId, sink);
    }
    emit({ type: "session", sessionKey: threadId });

    if (input.signal.aborted) {
      finish("cancelled");
    } else {
      prompt.current = buildPrompt(input, resuming, false);
      const userInput: unknown[] = [{ type: "text", text: prompt.current.text, text_elements: [] }, ...prompt.current.images.map((p) => ({ type: "localImage", path: p }))];
      const res: any = await server.request(
        "turn/start",
        {
          threadId,
          input: userInput,
          cwd: input.cwd,
          approvalPolicy: policy.approvalPolicy,
          sandboxPolicy: sandboxPolicyObject(policy.sandbox, input.cwd),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        },
        120_000,
      );
      if (!turnId && res?.turn?.id) turnId = res.turn.id;
      if (input.signal.aborted) void interrupt();
    }
    await donePromise;
  } catch (e) {
    if (e instanceof MethodNotSupported && !emittedAnything) throw e;
    if (!finished) {
      if (input.signal.aborted) finish("cancelled");
      else {
        const msg = (e as Error)?.message ?? String(e);
        emit({ type: "error", message: decorateError(`Codex lỗi: ${msg}`, null) });
        finish("error");
      }
    }
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    for (const t of tools.values()) if (t.timer) clearTimeout(t.timer);
    prompt.current?.cleanup();
    unsubscribe?.();
    if (threadId && !server.closed) {
      server.request("thread/unsubscribe", { threadId }, 15_000).catch(() => undefined);
    }
  }
  emit({ type: "done", stopReason: await donePromise });
}

export function decorateError(msg: string, info: unknown): string {
  if (info === "unauthorized" || /401|unauthori[sz]ed|not logged in|login|re-?authenticate|token.*(expired|invalid)/i.test(msg)) {
    return `${msg} — hãy đăng nhập lại tài khoản Codex trong Settings → Accounts.`;
  }
  if (info === "usageLimitExceeded" || /usage limit|rate limit/i.test(msg)) return `${msg} — đã chạm giới hạn sử dụng của gói ChatGPT.`;
  if (info === "modelNotFound" || /model.*not (found|supported)/i.test(msg)) return `${msg} — model không khả dụng cho tài khoản này (chọn model khác).`;
  return msg;
}
