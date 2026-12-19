/**
 * Gemini CLI provider (kind "gemini-cli"): drives the official Gemini CLI logged in with a Google account.
 * selfExecutesTools=true – the CLI runs its own tools; we report them as native_tool events.
 *
 * Per run:
 *   <bin> [-m model] --approval-mode <mode> -o stream-json [--resume <sessionId>]   (prompt on stdin → headless mode)
 *   env: GEMINI_CLI_HOME=<configDir> (multi-account), GEMINI_CLI_SYSTEM_SETTINGS_PATH=<per-run settings.json>
 *   per-run settings: mcpServers.hipide = { httpUrl: input.hostMcp.url, trust: true } + extra MCP servers,
 *                     hooks.BeforeTool = HipIDE approval hook (ask / auto-edit modes), selected auth type.
 *
 * stream-json events (verified in CLI 0.74 source): init{session_id,model}, message{role,content,delta},
 * tool_use{tool_name,tool_id,parameters}, tool_result{tool_id,status,output,error}, error{severity,message},
 * result{status,error?,stats{input_tokens,output_tokens,...}}.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo, ToolCallStatus } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, RunInput } from "../types.ts";
import { killTree, resolveSpawn, runCli } from "../util/cli.ts";
import { errorMessage } from "../util/retry.ts";
import { EDIT_TOOLS, READ_ONLY_TOOLS, approvalHookCommand, startApprovalServer, type ApprovalServer, type HookRequest } from "./approval.ts";
import {
  GEMINI_CLI_FALLBACK_MODELS,
  cachedEmail,
  geminiEnv,
  hasOauthCreds,
  isDefaultHome,
  listCliModels,
  readSystemSettings,
  resolveGeminiBin,
  resolveGeminiHome,
  selectedAuthType,
  stripAnsi,
  truncateMiddle,
} from "./cli-shared.ts";
import { createGeminiLogin } from "./cli-login.ts";

const KIND = "gemini-cli" as const;
const MAX_HISTORY_CHARS = 60_000;
const MAX_TOOL_OUTPUT = 20_000;
const isWin = process.platform === "win32";

// ───────────────────────── prompt ─────────────────────────

function safeJson(v: unknown, max = 2000): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return String(v);
  }
}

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

/**
 * The text sent on stdin. Fresh session: system instructions + transcript of earlier messages + latest user turn.
 * Resumed session: only the trailing user messages (the CLI already holds the rest).
 * Images are written to a temp dir and referenced with @path (the dir is added via --include-directories).
 */
function buildPrompt(input: RunInput, resuming: boolean, imageDir: string): { text: string; images: number } {
  const history = input.history;
  let start = history.length;
  while (start > 0 && history[start - 1].role === "user") start--;
  const trailing = history.slice(start);
  const earlier = history.slice(0, start);
  const parts: string[] = [];
  if (!resuming && input.system.trim()) parts.push(`<system_instructions>\n${input.system.trim()}\n</system_instructions>`);
  if (!resuming && earlier.length) {
    let transcript = earlier.map((m) => `### ${m.role === "user" ? "User" : "Assistant"}\n${blocksToText(m.content)}`).join("\n\n");
    if (transcript.length > MAX_HISTORY_CHARS) transcript = "…(earlier messages omitted)…\n" + transcript.slice(-MAX_HISTORY_CHARS);
    parts.push(`<conversation_history>\n${transcript}\n</conversation_history>\n\nContinue the conversation. The latest message follows.`);
  }
  let images = 0;
  for (const m of trailing) {
    for (const b of m.content) {
      if (b.type === "text" && b.text.trim()) parts.push(b.text);
      else if (b.type === "tool_result") parts.push(`[tool result${b.isError ? " (error)" : ""}]\n${b.content}`);
      else if (b.type === "image") {
        try {
          mkdirSync(imageDir, { recursive: true });
          const ext = (b.mime.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "png";
          const file = path.join(imageDir, `image-${++images}.${ext}`);
          writeFileSync(file, Buffer.from(b.dataBase64, "base64"));
          // @-references: posix separators, spaces escaped
          parts.push(`@${file.replace(/\\/g, "/").replace(/ /g, "\\ ")}`);
        } catch {
          parts.push("[image attachment could not be passed to Gemini CLI]");
        }
      }
    }
  }
  if (!trailing.length && !parts.length) parts.push("Continue.");
  return { text: parts.join("\n\n"), images };
}

// ───────────────────────── settings ─────────────────────────

function mcpName(name: string): string {
  // Gemini CLI parses mcp_<server>_<tool> at the first underscore → no underscores in server aliases
  return name.replace(/[^a-zA-Z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "server";
}

function mcpServersFor(input: RunInput): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  for (const s of input.extraMcpServers ?? []) {
    const c = (s.config ?? {}) as Record<string, any>;
    const name = mcpName(s.name);
    const headers = c.headers && typeof c.headers === "object" ? Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k, String(v)])) : undefined;
    if (typeof c.command === "string" && c.command) {
      servers[name] = {
        command: c.command,
        args: Array.isArray(c.args) ? c.args.map(String) : [],
        ...(c.env && typeof c.env === "object" ? { env: Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, String(v)])) } : {}),
        ...(typeof c.cwd === "string" ? { cwd: c.cwd } : {}),
      };
    } else if (typeof c.url === "string" && c.url) {
      servers[name] = c.type === "sse" ? { url: c.url, ...(headers ? { headers } : {}) } : { httpUrl: c.url, ...(headers ? { headers } : {}) };
    } else if (typeof c.httpUrl === "string" && c.httpUrl) {
      servers[name] = { httpUrl: c.httpUrl, ...(headers ? { headers } : {}) };
    }
  }
  if (input.hostMcp?.url) {
    servers[mcpName(input.hostMcp.name || "hipide")] = { httpUrl: input.hostMcp.url, trust: true, timeout: 30 * 60 * 1000, description: "HipIDE host tools" };
  }
  return servers;
}

type ApprovalMode = "default" | "auto_edit" | "yolo" | "plan";

function approvalPlan(input: RunInput): { mode: ApprovalMode; hook: boolean } {
  const hookOff = input.account.options?.approvalHook === "off";
  switch (input.permissionMode) {
    case "read-only":
      return { mode: "plan", hook: false };
    case "full-auto":
      return { mode: "yolo", hook: false };
    case "auto-edit":
      return hookOff ? { mode: "auto_edit", hook: false } : { mode: "yolo", hook: true };
    case "ask":
    default:
      return hookOff ? { mode: "default", hook: false } : { mode: "yolo", hook: true };
  }
}

function deepMerge(a: Record<string, any>, b: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

// ───────────────────────── process ─────────────────────────

function spawnGemini(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const r = resolveSpawn(bin, args);
  return spawn(r.command, r.args, {
    cwd,
    env,
    shell: r.shell,
    windowsHide: true,
    windowsVerbatimArguments: r.windowsVerbatimArguments,
    stdio: ["pipe", "pipe", "pipe"],
    // own process group on POSIX so the CLI's relaunched child dies with it
    detached: !isWin,
  });
}

function killGemini(child: ChildProcess): void {
  if (child.exitCode !== null) return;
  if (!isWin && child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
      setTimeout(() => {
        try {
          if (child.exitCode === null) process.kill(-child.pid!, "SIGKILL");
        } catch {
          /* gone */
        }
      }, 3000).unref?.();
      return;
    } catch {
      /* fall through */
    }
  }
  killTree(child);
}

function toolSummary(name: string, input: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "run_shell_command":
      return `Run: ${s(input.command).slice(0, 300)}`;
    case "write_file":
      return `Write ${s(input.file_path)}`;
    case "replace":
    case "edit":
      return `Edit ${s(input.file_path)}`;
    case "web_fetch":
      return `Fetch ${s(input.prompt).slice(0, 200)}`;
    default:
      return `${name} ${safeJson(input, 200)}`;
  }
}

interface ToolState {
  id: string;
  name: string;
  input: unknown;
  status: ToolCallStatus;
  approvalClaimed: boolean;
}

async function runGeminiCli(ctx: AppContext, input: RunInput, onEvent: (e: ProviderEvent) => void, allowResumeRetry: boolean): Promise<void> {
  const opts = input.account.options ?? {};
  let finished = false;
  const emit = (e: ProviderEvent) => {
    if (finished) return;
    try {
      onEvent(e);
    } catch (err) {
      ctx.log.warn(`[gemini-cli] onEvent threw: ${errorMessage(err)}`);
    }
  };
  const finish = (stopReason: Extract<ProviderEvent, { type: "done" }>["stopReason"]) => {
    if (finished) return;
    emit({ type: "done", stopReason });
    finished = true;
  };

  if (input.signal.aborted) return finish("cancelled");

  const home = resolveGeminiHome(opts.configDir);
  if (home && !hasOauthCreds(opts.configDir)) {
    emit({ type: "error", message: "Tài khoản Gemini CLI này chưa đăng nhập Google (không thấy oauth_creds.json). Hãy đăng nhập lại trong Settings → Accounts." });
    return finish("error");
  }

  let bin;
  try {
    bin = resolveGeminiBin(opts);
  } catch (e) {
    emit({ type: "error", message: errorMessage(e) });
    return finish("error");
  }

  const runDir = path.join(os.tmpdir(), "hipide-gemini", `run-${input.meta.runId}-${randomUUID().slice(0, 8)}`);
  const imageDir = path.join(runDir, "images");
  const resume = input.sessionKey?.trim() || null;
  const { text: prompt, images } = buildPrompt(input, !!resume, imageDir);
  const plan = approvalPlan(input);

  const tools = new Map<string, ToolState>();
  const order: ToolState[] = [];
  let approvalServer: ApprovalServer | null = null;

  const emitTool = (t: ToolState, extra: { output?: string; isError?: boolean } = {}) =>
    emit({ type: "native_tool", callId: t.id, name: t.name, input: t.input, status: t.status, ...extra });

  const decide = async (req: HookRequest): Promise<{ decision: "allow" | "deny"; reason?: string }> => {
    const name = String(req.tool_name ?? "");
    const toolInput = req.tool_input && typeof req.tool_input === "object" ? (req.tool_input as Record<string, unknown>) : {};
    const hostPrefix = `mcp_${mcpName(input.hostMcp?.name || "hipide")}_`;
    if (READ_ONLY_TOOLS.has(name) || name.startsWith(hostPrefix)) return { decision: "allow" };
    if (input.permissionMode === "auto-edit" && EDIT_TOOLS.has(name)) return { decision: "allow" };
    if (input.signal.aborted) return { decision: "deny", reason: "Run cancelled." };
    // correlate with the tool_use event on stdout (may arrive slightly after the hook call)
    let t: ToolState | undefined;
    for (let i = 0; i < 20 && !t; i++) {
      t = order.find((x) => !x.approvalClaimed && x.name === name && x.status !== "done" && x.status !== "error");
      if (!t) await new Promise((r) => setTimeout(r, 50));
    }
    if (!t) {
      t = { id: `gcli_${randomUUID().slice(0, 12)}`, name, input: toolInput, status: "pending", approvalClaimed: false };
      tools.set(t.id, t);
      order.push(t);
    }
    t.approvalClaimed = true;
    if (!input.requestApproval) {
      t.status = "denied";
      emitTool(t);
      return { decision: "deny", reason: "Approval is not available for this run; the tool was blocked." };
    }
    t.status = "awaiting-approval";
    emitTool(t);
    let decision: "allow" | "deny" = "deny";
    try {
      decision = await input.requestApproval({ callId: t.id, tool: name, input: toolInput, summary: toolSummary(name, toolInput) });
    } catch (e) {
      ctx.log.warn(`[gemini-cli] requestApproval failed: ${errorMessage(e)}`);
    }
    t.status = decision === "allow" ? "running" : "denied";
    emitTool(t);
    return decision === "allow" ? { decision: "allow" } : { decision: "deny", reason: "The user denied this action in HipIDE. Do not retry it; ask or choose another approach." };
  };

  let child: ChildProcess | null = null;
  let resumeFailed = false;
  const onAbort = () => {
    if (child) killGemini(child);
  };

  try {
    mkdirSync(runDir, { recursive: true });
    if (plan.hook) approvalServer = await startApprovalServer(decide);

    // per-run system settings (highest precedence) – keeps any admin system settings
    let settings: Record<string, any> = readSystemSettings();
    const overlay: Record<string, any> = {};
    const servers = mcpServersFor(input);
    if (Object.keys(servers).length) overlay.mcpServers = servers;
    if (home && !selectedAuthType(opts.configDir)) overlay.security = { auth: { selectedType: "oauth-personal" } };
    if (approvalServer) {
      overlay.hooksConfig = { enabled: true };
      overlay.hooks = {
        BeforeTool: [
          {
            matcher: ".*",
            hooks: [
              {
                type: "command",
                name: "hipide-approval",
                command: approvalHookCommand(),
                timeout: 24 * 60 * 60 * 1000,
                env: { HIPIDE_APPROVAL_URL: approvalServer.url, HIPIDE_APPROVAL_TOKEN: approvalServer.token },
              },
            ],
          },
        ],
      };
    }
    settings = deepMerge(settings, overlay);
    if (approvalServer && Array.isArray(settings.hooksConfig?.disabled)) {
      settings.hooksConfig.disabled = settings.hooksConfig.disabled.filter((n: unknown) => n !== "hipide-approval");
    }
    const settingsPath = path.join(runDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");

    const args = [...bin.prefix, "-o", "stream-json", "--approval-mode", plan.mode];
    const model = input.model?.trim();
    if (model && model !== "auto") args.push("-m", model);
    if (resume) args.push("--resume", resume);
    if (images) args.push("--include-directories", imageDir);
    const extraArgs = (opts.extraArgs ?? "").trim();
    if (extraArgs) args.push(...extraArgs.split(/\s+/));

    const env = geminiEnv(opts, { GEMINI_CLI_SYSTEM_SETTINGS_PATH: settingsPath });
    child = spawnGemini(bin.bin, args, input.cwd, env);
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (input.signal.aborted) onAbort();

    child.stdin?.on("error", () => undefined);
    child.stdin?.end(prompt, "utf8");

    let stderrTail = "";
    let lastError: string | null = null;
    let resultStatus: "success" | "error" | null = null;
    let resultError: string | null = null;
    let sawText = false;

    const handle = (ev: Record<string, any>) => {
      switch (ev.type) {
        case "init":
          if (typeof ev.session_id === "string" && ev.session_id) emit({ type: "session", sessionKey: ev.session_id });
          break;
        case "message":
          if (ev.role === "assistant" && typeof ev.content === "string" && ev.content) {
            sawText = true;
            emit({ type: "text_delta", text: ev.content });
          }
          break;
        case "tool_use": {
          const id = String(ev.tool_id || `gcli_${randomUUID().slice(0, 12)}`);
          const existing = tools.get(id);
          const t: ToolState = existing ?? { id, name: String(ev.tool_name ?? "tool"), input: ev.parameters ?? {}, status: "running", approvalClaimed: false };
          if (!existing) {
            tools.set(id, t);
            order.push(t);
          }
          emitTool(t);
          break;
        }
        case "tool_result": {
          const id = String(ev.tool_id ?? "");
          let t = tools.get(id);
          if (!t) {
            t = { id: id || `gcli_${randomUUID().slice(0, 12)}`, name: "tool", input: {}, status: "running", approvalClaimed: true };
            tools.set(t.id, t);
          }
          const isError = ev.status === "error";
          let output = typeof ev.output === "string" ? ev.output : ev.output != null ? safeJson(ev.output, MAX_TOOL_OUTPUT) : "";
          if (isError && ev.error?.message && !output.includes(ev.error.message)) output = output ? `${output}\n${ev.error.message}` : String(ev.error.message);
          t.status = t.status === "denied" ? "denied" : isError ? "error" : "done";
          emitTool(t, { output: truncateMiddle(output, MAX_TOOL_OUTPUT), isError });
          break;
        }
        case "error":
          if (typeof ev.message === "string" && ev.message) {
            if (ev.severity === "error") lastError = ev.message;
            emit({ type: "activity", text: `Gemini CLI: ${ev.message.slice(0, 500)}` });
          }
          break;
        case "result": {
          resultStatus = ev.status === "error" ? "error" : "success";
          if (ev.error?.message) resultError = String(ev.error.message);
          const st = ev.stats;
          if (st && (typeof st.input_tokens === "number" || typeof st.output_tokens === "number")) {
            emit({ type: "usage", usage: { inputTokens: Number(st.input_tokens) || 0, outputTokens: Number(st.output_tokens) || 0 } });
          }
          break;
        }
        default:
          break;
      }
    };

    let buf = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith("{")) {
          try {
            handle(JSON.parse(line));
            continue;
          } catch {
            /* not JSON – treat as log */
          }
        }
        stderrTail = (stderrTail + "\n" + stripAnsi(line)).slice(-4000);
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d: string) => {
      stderrTail = (stderrTail + stripAnsi(d)).slice(-4000);
    });

    const code: number | null = await new Promise((resolve) => {
      child!.once("error", (e) => {
        stderrTail += `\n${errorMessage(e)}`;
        resolve(-1);
      });
      child!.once("close", (c) => resolve(c));
    });
    if (buf.trim().startsWith("{")) {
      try {
        handle(JSON.parse(buf.trim()));
      } catch {
        /* ignore */
      }
    }

    // tools left mid-flight (killed / crashed)
    for (const t of order) {
      if (t.status === "running" || t.status === "pending" || t.status === "awaiting-approval") {
        t.status = input.signal.aborted ? "denied" : "error";
        emitTool(t, { output: input.signal.aborted ? "Cancelled." : "Gemini CLI exited before the tool finished.", isError: true });
      }
    }

    if (input.signal.aborted) return finish("cancelled");

    const tail = stderrTail.trim().split("\n").filter(Boolean).slice(-6).join("\n");
    if (resume && !sawText && allowResumeRetry && (code === 42 || /Error resuming session|Invalid session identifier|No previous sessions/i.test(stderrTail))) {
      resumeFailed = true; // retried below, after cleanup
    } else if (resultStatus === "success") return finish("end_turn");
    else {
    if (resultStatus === "error" || code !== 0) {
      let msg = resultError || lastError || tail || `Gemini CLI exited with code ${code}`;
      if (/no longer supported for Gemini Code Assist/i.test(msg + stderrTail)) {
        emit({ type: "error", message: "Google không còn cho tài khoản cá nhân dùng Gemini CLI. Hãy thêm Gemini bằng API key (lấy ở aistudio.google.com) trong Settings → Accounts." });
        return finish("error");
      }
      if (code === 41 || /authenticat|login|oauth|credential/i.test(msg)) msg = `Gemini CLI chưa đăng nhập hoặc phiên Google đã hết hạn – hãy đăng nhập lại tài khoản này.\n${msg}`;
      if (/Maximum session turns|turn limit/i.test(msg) || code === 53) {
        emit({ type: "error", message: msg });
        return finish("max_tokens");
      }
      emit({ type: "error", message: `Gemini CLI: ${msg}` });
      return finish("error");
    }
    return finish("end_turn");
    }
  } catch (e) {
    if (input.signal.aborted) return finish("cancelled");
    emit({ type: "error", message: `Gemini CLI: ${errorMessage(e)}` });
    return finish("error");
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    if (child) killGemini(child);
    approvalServer?.close();
    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  // only reached when resuming the previous CLI session failed
  if (resumeFailed && !input.signal.aborted) {
    emit({ type: "activity", text: "Không tìm thấy phiên Gemini CLI trước đó – bắt đầu phiên mới." });
    return runGeminiCli(ctx, { ...input, sessionKey: null }, onEvent, false);
  }
  if (!finished) finish(input.signal.aborted ? "cancelled" : "error");
}

// ───────────────────────── provider ─────────────────────────

const modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

export function createGeminiCliProvider(ctx: AppContext): Provider {
  const login = createGeminiLogin(ctx);
  return {
    info: {
      kind: KIND,
      displayName: "Gemini CLI (Google account)",
      authModes: ["account"],
      description: "Dùng Gemini CLI chính thức với tài khoản Google (gói miễn phí / Google AI Pro / Ultra). Mỗi tài khoản có thư mục cấu hình riêng (GEMINI_CLI_HOME).",
      selfExecutesTools: true,
      supportsLogin: true,
    },

    async listModels(account: AccountWithSecret) {
      const key = `${account.options?.binPath ?? ""}|${account.options?.configDir ?? ""}`;
      const hit = modelCache.get(key);
      if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.models;
      try {
        const models = await listCliModels(account.options);
        if (models.length) {
          modelCache.set(key, { at: Date.now(), models });
          return models;
        }
      } catch (e) {
        ctx.log.warn(`[gemini-cli] --list-models failed, using fallback list: ${errorMessage(e)}`);
      }
      return GEMINI_CLI_FALLBACK_MODELS;
    },

    async test(account: AccountWithSecret) {
      const opts = account.options ?? {};
      let bin;
      try {
        bin = resolveGeminiBin(opts);
      } catch (e) {
        return { ok: false, message: errorMessage(e) };
      }
      let version = "";
      try {
        const r = await runCli(bin.bin, [...bin.prefix, "--version"], { env: geminiEnv(opts), timeoutMs: 120_000, cwd: os.tmpdir() });
        if (r.timedOut) return { ok: false, message: "`gemini --version` quá thời gian (timeout)." };
        if (r.code !== 0) return { ok: false, message: `Gemini CLI lỗi: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}` };
        version = r.stdout.trim().split(/\s+/).pop() ?? "";
      } catch (e) {
        return { ok: false, message: errorMessage(e) };
      }
      const via = bin.via === "npx" ? " via npx" : "";
      const email = cachedEmail(opts.configDir);
      if (hasOauthCreds(opts.configDir)) {
        return { ok: true, message: `Gemini CLI ${version}${via} – đã đăng nhập Google${email ? ` (${email})` : ""}.`, email };
      }
      if (isDefaultHome(opts.configDir)) {
        // the user's own ~/.gemini may use an API key / Vertex / keychain storage we cannot inspect
        const auth = selectedAuthType(opts.configDir);
        if (auth || process.env.GEMINI_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI) {
          return { ok: true, message: `Gemini CLI ${version}${via} – dùng cấu hình ~/.gemini hiện có (${auth ?? "env"}).`, email };
        }
      }
      return { ok: false, message: "Gemini CLI chưa đăng nhập Google cho tài khoản này. Bấm “Đăng nhập” để đăng nhập lại." };
    },

    startLogin: (opts, onUpdate) => login.start(opts, onUpdate),
    submitLoginCode: (loginId, code) => login.submit(loginId, code),

    run(input: RunInput, onEvent: (e: ProviderEvent) => void) {
      return runGeminiCli(ctx, input, onEvent, true);
    },
  };
}
