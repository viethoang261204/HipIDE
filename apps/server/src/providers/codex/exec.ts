/**
 * Fallback transport: `codex exec --json` (one process per turn) for CLIs whose app-server is unusable.
 *
 * Verified JSONL events (codex-cli 0.177, same shapes as @openai/codex-sdk ThreadEvent):
 *   {"type":"thread.started","thread_id":"…"}  {"type":"turn.started"}
 *   {"type":"item.started"|"item.updated"|"item.completed","item":{"id","type":"agent_message"|"reasoning"|
 *     "command_execution"|"file_change"|"mcp_tool_call"|"web_search"|"todo_list"|"error",…}}
 *   {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens",…}}
 *   {"type":"turn.failed","error":{"message"}}  {"type":"error","message"}
 * No interactive approvals are possible here, so "ask" runs read-only.
 */
import type { ToolCallStatus } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import type { ProviderEvent, RunInput } from "../types.ts";
import { spawnCli } from "../util/cli.ts";
import { buildPrompt, mcpServersConfig, tomlValue } from "./prompt.ts";
import { decorateError, displayCommand } from "./run.ts";
import { accountOptions, cliBinOf, codexEnv, parseModel, safeJson, stripAnsi, truncate } from "./shared.ts";

const MAX_TOOL_OUTPUT = 20_000;

export async function runExecTurn(ctx: AppContext, input: RunInput, onEvent: (e: ProviderEvent) => void, allowResumeRetry = true): Promise<void> {
  const opts = accountOptions(input.account);
  const { model, effort: ownEffort } = parseModel(input.model, opts);
  const effort = input.effort ?? ownEffort;
  const resume = input.sessionKey || null;
  const prompt = buildPrompt(input, !!resume, true);

  const args = ["exec", "--json", "--skip-git-repo-check", "--color", "never", "-C", input.cwd];
  if (input.permissionMode === "full-auto") args.push("--dangerously-bypass-approvals-and-sandbox");
  else args.push("-s", input.permissionMode === "auto-edit" ? "workspace-write" : "read-only");
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort=${tomlValue(effort)}`);
  for (const [name, cfg] of Object.entries(mcpServersConfig(input))) args.push("-c", `mcp_servers.${name}=${tomlValue(cfg)}`);
  for (const img of prompt.images) args.push("-i", img);
  if (resume) args.push("resume", resume);
  args.push("-");

  let finished = false;
  let emittedAnything = false;
  let resumeFailed = false;
  let lastError: string | null = null;
  let stderrTail = "";
  const tools = new Map<string, { name: string; input: unknown; status: ToolCallStatus }>();
  let lastTextItem: string | null = null;
  const emit = (e: ProviderEvent) => {
    if (e.type === "text_delta" || e.type === "thinking_delta" || e.type === "native_tool") emittedAnything = true;
    try {
      onEvent(e);
    } catch (err) {
      ctx.log.warn("[codex] onEvent threw", err);
    }
  };
  const tool = (id: string, name: string, toolInput: unknown, status: ToolCallStatus, output?: string, isError?: boolean) => {
    tools.set(id, { name, input: toolInput, status });
    lastTextItem = null;
    emit({ type: "native_tool", callId: id, name, input: toolInput, status, ...(output != null ? { output: truncate(output, MAX_TOOL_OUTPUT) } : {}), ...(isError ? { isError } : {}) });
  };
  const finish = (reason: Extract<ProviderEvent, { type: "done" }>["stopReason"]) => {
    if (finished) return;
    finished = true;
    for (const [id, t] of tools) if (t.status === "running") tool(id, t.name, t.input, reason === "end_turn" ? "done" : "error", undefined, reason !== "end_turn");
    emit({ type: "done", stopReason: reason });
  };

  const handleItem = (phase: "started" | "updated" | "completed", item: any) => {
    const id = String(item?.id ?? "");
    const done = phase === "completed";
    switch (item?.type) {
      case "agent_message":
        if (done && item.text) {
          emit({ type: "text_delta", text: (lastTextItem && lastTextItem !== id ? "\n\n" : "") + item.text });
          lastTextItem = id;
        }
        break;
      case "reasoning":
        if (done && item.text) emit({ type: "thinking_delta", text: item.text });
        break;
      case "command_execution": {
        const st: ToolCallStatus = !done ? "running" : item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0) ? "error" : "done";
        tool(id, "shell", { command: displayCommand(item.command) }, st, item.aggregated_output || undefined, st === "error");
        break;
      }
      case "file_change": {
        const changes = (item.changes ?? []).map((c: any) => ({ path: c.path, kind: c.kind }));
        const st: ToolCallStatus = !done ? "running" : item.status === "failed" ? "error" : "done";
        tool(id, "apply_patch", { path: changes[0]?.path, changes }, st, done ? changes.map((c: any) => `${c.kind} ${c.path}`).join("\n") : undefined, st === "error");
        break;
      }
      case "mcp_tool_call": {
        const failed = item.status === "failed" || !!item.error;
        const st: ToolCallStatus = !done && item.status === "in_progress" ? "running" : failed ? "error" : "done";
        const out = item.error?.message ?? (item.result?.content ?? []).map((c: any) => (c?.type === "text" ? c.text : safeJson(c, 2000))).join("\n");
        tool(id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {}, st, st === "running" ? undefined : out, failed);
        break;
      }
      case "web_search":
        tool(id, "web_search", { query: item.query }, done ? "done" : "running");
        break;
      case "todo_list": {
        const text = (item.items ?? []).map((t: any) => `${t.completed ? "[x]" : "[ ]"} ${t.text}`).join("\n");
        tool(id, "update_plan", { plan: text }, "done", text);
        break;
      }
      case "error":
        if (item.message) emit({ type: "activity", text: String(item.message).slice(0, 300) });
        break;
      default:
        break;
    }
  };

  let child: ReturnType<typeof spawnCli>;
  try {
    child = spawnCli(cliBinOf(opts), args, { cwd: input.cwd, env: codexEnv(opts), signal: input.signal });
  } catch (e) {
    prompt.cleanup();
    emit({ type: "error", message: (e as Error).message });
    finish("error");
    return;
  }
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (d: string) => {
    stderrTail = (stderrTail + d).slice(-6000);
  });
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(prompt.text);

  let buf = "";
  const onLine = (line: string) => {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    switch (ev.type) {
      case "thread.started":
        if (ev.thread_id) emit({ type: "session", sessionKey: ev.thread_id });
        break;
      case "item.started":
      case "item.updated":
      case "item.completed":
        handleItem(ev.type.slice(5) as "started" | "updated" | "completed", ev.item);
        break;
      case "turn.completed": {
        const u = ev.usage ?? {};
        emit({ type: "usage", usage: { inputTokens: Number(u.input_tokens ?? 0), cachedTokens: Number(u.cached_input_tokens ?? 0), outputTokens: Number(u.output_tokens ?? 0) } });
        finish("end_turn");
        break;
      }
      case "turn.failed":
        lastError = ev.error?.message ?? "Codex turn failed";
        break;
      case "error":
        lastError = ev.message ?? lastError;
        break;
      default:
        break;
    }
  };
  child.stdout?.on("data", (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });

  const code = await new Promise<number | null>((resolve) => {
    child.on("error", (e) => {
      lastError = lastError ?? e.message;
      resolve(-1);
    });
    child.on("close", (c) => resolve(c));
  });
  if (buf.trim()) onLine(buf.trim());
  prompt.cleanup();

  if (!finished) {
    if (input.signal.aborted) finish("cancelled");
    else {
      const tail = stripAnsi(stderrTail).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-4).join("\n");
      const msg = lastError || tail || `codex exec exited with code ${code}`;
      if (resume && allowResumeRetry && !emittedAnything && /no (rollout|session|conversation) found|not found/i.test(`${msg}\n${tail}`)) {
        resumeFailed = true;
      } else {
        emit({ type: "error", message: decorateError(msg, null) });
        finish("error");
      }
    }
  }
  if (resumeFailed) {
    emit({ type: "activity", text: "Previous Codex session not found – starting a new session." });
    return runExecTurn(ctx, { ...input, sessionKey: null }, onEvent, false);
  }
}
