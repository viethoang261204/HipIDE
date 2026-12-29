/**
 * OpenAI-compatible chat-completions provider ("openai-compat").
 * Works with OpenAI and any relay / gateway speaking the same API: OpenRouter, DeepSeek, Groq, Together,
 * xAI, Mistral, Fireworks, Ollama, LM Studio, vLLM, one-api / new-api proxies bought from 3rd-party sites, ...
 *
 * Account fields used:
 *   baseUrl                     – default https://api.openai.com/v1
 *   secret                      – API key (optional for local servers like Ollama / LM Studio)
 *   options["header:<Name>"]    – extra HTTP headers (e.g. header:HTTP-Referer, header:X-Title)
 *   options.organization / options.project – OpenAI org / project ids
 *   options.maxTokens           – max output tokens per call
 *   options.temperature         – sampling temperature
 *   options.reasoningEffort     – "low" | "medium" | "high" (o-series / gpt-5 / OpenRouter reasoning models)
 *   options.noStreamUsage = "1" – don't send stream_options.include_usage (for relays that reject it)
 */
import OpenAI from "openai";
import type { ModelInfo } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, ProviderMessage, RunInput } from "./types.ts";
import type { ToolSpec } from "../tools/types.ts";
import { sanitizeJsonSchema, sanitizeToolName } from "./util/json-schema.ts";
import { errorMessage, httpStatusOf, isAbortError, withRetry } from "./util/retry.ts";

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

// ───────────────────────── curated model lists ─────────────────────────

const m = (id: string, label?: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, label: label ?? id, supportsTools: true, ...extra });

const CURATED: Array<{ match: RegExp; models: ModelInfo[] }> = [
  {
    match: /api\.openai\.com/,
    models: [
      m("gpt-5", "GPT-5", { contextWindow: 400_000, supportsVision: true }),
      m("gpt-5-mini", "GPT-5 mini", { contextWindow: 400_000, supportsVision: true }),
      m("gpt-5-nano", "GPT-5 nano", { contextWindow: 400_000, supportsVision: true }),
      m("gpt-4.1", "GPT-4.1", { contextWindow: 1_047_576, supportsVision: true }),
      m("gpt-4.1-mini", "GPT-4.1 mini", { contextWindow: 1_047_576, supportsVision: true }),
      m("gpt-4o", "GPT-4o", { contextWindow: 128_000, supportsVision: true }),
      m("gpt-4o-mini", "GPT-4o mini", { contextWindow: 128_000, supportsVision: true }),
      m("o4-mini", "o4-mini", { contextWindow: 200_000, supportsVision: true }),
      m("o3", "o3", { contextWindow: 200_000, supportsVision: true }),
    ],
  },
  {
    match: /openrouter\.ai/,
    models: [
      m("anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5", { contextWindow: 200_000, supportsVision: true }),
      m("anthropic/claude-opus-4.1", "Claude Opus 4.1", { contextWindow: 200_000, supportsVision: true }),
      m("openai/gpt-5", "GPT-5", { contextWindow: 400_000, supportsVision: true }),
      m("openai/gpt-4.1", "GPT-4.1", { contextWindow: 1_047_576, supportsVision: true }),
      m("google/gemini-2.5-pro", "Gemini 2.5 Pro", { contextWindow: 1_048_576, supportsVision: true }),
      m("google/gemini-2.5-flash", "Gemini 2.5 Flash", { contextWindow: 1_048_576, supportsVision: true }),
      m("deepseek/deepseek-chat-v3.1", "DeepSeek V3.1", { contextWindow: 163_840 }),
      m("qwen/qwen3-coder", "Qwen3 Coder", { contextWindow: 262_144 }),
      m("moonshotai/kimi-k2", "Kimi K2", { contextWindow: 131_072 }),
      m("x-ai/grok-code-fast-1", "Grok Code Fast 1", { contextWindow: 256_000 }),
      m("z-ai/glm-4.6", "GLM 4.6", { contextWindow: 202_752 }),
    ],
  },
  {
    match: /deepseek\.com/,
    models: [m("deepseek-chat", "DeepSeek Chat", { contextWindow: 128_000 }), m("deepseek-reasoner", "DeepSeek Reasoner", { contextWindow: 128_000 })],
  },
  {
    match: /groq\.com/,
    models: [
      m("moonshotai/kimi-k2-instruct-0905", "Kimi K2 (Groq)", { contextWindow: 262_144 }),
      m("openai/gpt-oss-120b", "GPT-OSS 120B (Groq)", { contextWindow: 131_072 }),
      m("llama-3.3-70b-versatile", "Llama 3.3 70B", { contextWindow: 131_072 }),
      m("qwen/qwen3-32b", "Qwen3 32B", { contextWindow: 131_072 }),
    ],
  },
  {
    match: /together\.(xyz|ai)/,
    models: [
      m("Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8", "Qwen3 Coder 480B", { contextWindow: 262_144 }),
      m("deepseek-ai/DeepSeek-V3.1", "DeepSeek V3.1", { contextWindow: 131_072 }),
      m("moonshotai/Kimi-K2-Instruct-0905", "Kimi K2", { contextWindow: 262_144 }),
      m("meta-llama/Llama-3.3-70B-Instruct-Turbo", "Llama 3.3 70B Turbo", { contextWindow: 131_072 }),
    ],
  },
  {
    match: /api\.x\.ai/,
    models: [
      m("grok-4", "Grok 4", { contextWindow: 256_000, supportsVision: true }),
      m("grok-code-fast-1", "Grok Code Fast 1", { contextWindow: 256_000 }),
      m("grok-3-mini", "Grok 3 mini", { contextWindow: 131_072 }),
    ],
  },
  {
    match: /mistral\.ai/,
    models: [
      m("mistral-large-latest", "Mistral Large", { contextWindow: 131_072 }),
      m("codestral-latest", "Codestral", { contextWindow: 256_000 }),
      m("devstral-medium-latest", "Devstral Medium", { contextWindow: 131_072 }),
      m("mistral-small-latest", "Mistral Small", { contextWindow: 131_072, supportsVision: true }),
    ],
  },
  {
    match: /fireworks\.ai/,
    models: [
      m("accounts/fireworks/models/qwen3-coder-480b-a35b-instruct", "Qwen3 Coder 480B", { contextWindow: 262_144 }),
      m("accounts/fireworks/models/deepseek-v3p1", "DeepSeek V3.1", { contextWindow: 163_840 }),
      m("accounts/fireworks/models/kimi-k2-instruct-0905", "Kimi K2", { contextWindow: 262_144 }),
    ],
  },
  {
    match: /(localhost|127\.0\.0\.1):11434/,
    models: [m("qwen2.5-coder:7b", "Qwen2.5 Coder 7B (Ollama)"), m("llama3.1:8b", "Llama 3.1 8B (Ollama)"), m("qwen3:8b", "Qwen3 8B (Ollama)")],
  },
  {
    match: /(localhost|127\.0\.0\.1):1234/,
    models: [m("local-model", "LM Studio loaded model")],
  },
];

export function curatedModels(baseUrl: string): ModelInfo[] {
  return CURATED.find((c) => c.match.test(baseUrl))?.models ?? [];
}

const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/i.test(u);

// ───────────────────────── client ─────────────────────────

function baseUrlOf(account: AccountWithSecret): string {
  return (account.baseUrl?.trim() || OPENAI_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function clientFor(account: AccountWithSecret): OpenAI {
  const opts = account.options ?? {};
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts)) {
    if (k.toLowerCase().startsWith("header:") && v) headers[k.slice(7).trim()] = v;
  }
  const baseURL = baseUrlOf(account);
  if (/openrouter\.ai/.test(baseURL)) {
    headers["HTTP-Referer"] ??= "https://github.com/hipide/hipide";
    headers["X-Title"] ??= "HipIDE";
  }
  return new OpenAI({
    apiKey: account.secret || (isLocal(baseURL) ? "local" : "missing-api-key"),
    baseURL,
    organization: opts.organization || null,
    project: opts.project || null,
    defaultHeaders: headers,
    maxRetries: 0, // we retry ourselves (only before any output was streamed)
    timeout: 10 * 60 * 1000,
  });
}

// ───────────────────────── history conversion ─────────────────────────

type OAMessage = Record<string, any>;

function blocksText(blocks: ProviderBlock[]): string {
  return blocks
    .filter((b): b is Extract<ProviderBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export function toOpenAIMessages(system: string, history: ProviderMessage[], nameMap: Map<string, string>, opts: { replayReasoning: boolean }): OAMessage[] {
  const out: OAMessage[] = [];
  if (system?.trim()) out.push({ role: "system", content: system });
  const toApiName = (n: string) => nameMap.get(n) ?? sanitizeToolName(n);
  let openToolIds = new Set<string>();

  for (const msg of history) {
    if (msg.role === "assistant") {
      const text = blocksText(msg.content);
      const toolUses = msg.content.filter((b): b is Extract<ProviderBlock, { type: "tool_use" }> => b.type === "tool_use");
      const a: OAMessage = { role: "assistant", content: text || (toolUses.length ? null : "") };
      if (toolUses.length) {
        a.tool_calls = toolUses.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: toApiName(t.name), arguments: JSON.stringify(t.input ?? {}) },
        }));
        if (opts.replayReasoning) {
          const reasoning = msg.content
            .filter((b): b is Extract<ProviderBlock, { type: "raw" }> => b.type === "raw" && b.provider === "openai-compat")
            .map((b) => (b.data as { reasoning?: string })?.reasoning ?? "")
            .join("");
          if (reasoning) a.reasoning_content = reasoning;
        }
      }
      openToolIds = new Set(toolUses.map((t) => t.id));
      if (a.content === "" && !a.tool_calls) continue; // skip empty assistant turns
      out.push(a);
      continue;
    }

    // user message: tool results first (they must directly follow the assistant tool_calls)
    const results = msg.content.filter((b): b is Extract<ProviderBlock, { type: "tool_result" }> => b.type === "tool_result");
    const orphanTexts: string[] = [];
    for (const r of results) {
      const content = (r.isError ? "[error] " : "") + (r.content || "(no output)");
      if (openToolIds.has(r.toolUseId)) {
        out.push({ role: "tool", tool_call_id: r.toolUseId, content });
        openToolIds.delete(r.toolUseId);
      } else orphanTexts.push(`[tool result ${r.toolUseId}]\n${content}`);
    }
    // every tool_call must get an answer or the API rejects the request
    for (const id of openToolIds) out.push({ role: "tool", tool_call_id: id, content: "(no result – call was interrupted)" });
    openToolIds = new Set();

    const parts: OAMessage[] = [];
    for (const t of orphanTexts) parts.push({ type: "text", text: t });
    for (const b of msg.content) {
      if (b.type === "text" && b.text) parts.push({ type: "text", text: b.text });
      else if (b.type === "image") parts.push({ type: "image_url", image_url: { url: `data:${b.mime};base64,${b.dataBase64}` } });
    }
    if (!parts.length) continue;
    const onlyText = parts.every((p) => p.type === "text");
    out.push({ role: "user", content: onlyText ? parts.map((p) => p.text).join("\n\n") : parts });
  }
  // dangling tool calls at the end of history
  for (const id of openToolIds) out.push({ role: "tool", tool_call_id: id, content: "(no result)" });
  return out;
}

function toOpenAITools(tools: ToolSpec[]): { tools: OAMessage[]; nameMap: Map<string, string>; reverse: Map<string, string> } {
  const nameMap = new Map<string, string>();
  const reverse = new Map<string, string>();
  const list: OAMessage[] = [];
  for (const t of tools) {
    let api = sanitizeToolName(t.name);
    let i = 2;
    while (reverse.has(api) && reverse.get(api) !== t.name) api = sanitizeToolName(`${t.name}_${i++}`);
    nameMap.set(t.name, api);
    reverse.set(api, t.name);
    list.push({
      type: "function",
      function: {
        name: api,
        description: (t.description || t.name).slice(0, 1024),
        parameters: sanitizeJsonSchema(t.inputSchema, { target: "openai" }),
      },
    });
  }
  return { tools: list, nameMap, reverse };
}

// ───────────────────────── <think> tag splitter (Qwen / DeepSeek-R1 distills on Ollama etc.) ─────────────────────────

class ThinkSplitter {
  private inThink = false;
  private buf = "";
  private started = false;
  constructor(private emitText: (s: string) => void, private emitThink: (s: string) => void) {}

  push(chunk: string) {
    this.buf += chunk;
    for (;;) {
      if (!this.inThink) {
        // only treat <think> as reasoning when it opens the response (ignoring whitespace)
        if (!this.started) {
          const trimmed = this.buf.trimStart();
          if (!trimmed) return;
          if ("<think>".startsWith(trimmed) && trimmed.length < 7) return; // wait for more
          this.started = true;
          if (trimmed.startsWith("<think>")) {
            this.inThink = true;
            this.buf = trimmed.slice(7);
            continue;
          }
        }
        if (this.buf) this.emitText(this.buf);
        this.buf = "";
        return;
      }
      const end = this.buf.indexOf("</think>");
      if (end >= 0) {
        if (end > 0) this.emitThink(this.buf.slice(0, end));
        this.buf = this.buf.slice(end + 8).replace(/^\s+/, "");
        this.inThink = false;
        continue;
      }
      // keep a possible partial closing tag in the buffer
      let keep = 0;
      for (let k = Math.min(7, this.buf.length); k > 0; k--) {
        if ("</think>".startsWith(this.buf.slice(-k))) {
          keep = k;
          break;
        }
      }
      const emit = this.buf.slice(0, this.buf.length - keep);
      if (emit) this.emitThink(emit);
      this.buf = this.buf.slice(this.buf.length - keep);
      return;
    }
  }

  flush() {
    if (this.buf) (this.inThink ? this.emitThink : this.emitText)(this.buf);
    this.buf = "";
  }
}

// ───────────────────────── provider ─────────────────────────

function friendlyError(err: unknown, baseUrl: string): string {
  const status = httpStatusOf(err);
  const raw = errorMessage(err);
  if (status === 401) return `API key không hợp lệ hoặc đã hết hạn (401). Kiểm tra lại key cho ${baseUrl}. — ${raw}`;
  if (status === 403) return `Không có quyền truy cập (403) – key không được phép dùng model/endpoint này. — ${raw}`;
  if (status === 404) return `Không tìm thấy endpoint/model (404) tại ${baseUrl}. Base URL thường phải kết thúc bằng /v1 (vd. https://openrouter.ai/api/v1). — ${raw}`;
  if (status === 402) return `Tài khoản hết credit / cần thanh toán (402). — ${raw}`;
  if (status === 429) return `Bị giới hạn tốc độ hoặc hết quota (429). — ${raw}`;
  if (!status && /ECONNREFUSED|fetch failed|ENOTFOUND|Connection error/i.test(raw + String((err as any)?.cause?.code ?? ""))) {
    return `Không kết nối được tới ${baseUrl}${isLocal(baseUrl) ? " – server local (Ollama / LM Studio) đã chạy chưa?" : ""}. — ${raw}`;
  }
  return raw;
}

function parseArgs(raw: string): unknown {
  const s = raw.trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    // common breakage: trailing garbage or two concatenated objects – keep the first balanced object
    let depth = 0;
    let inStr = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (c === "\\") i++;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          return JSON.parse(s.slice(0, i + 1));
        } catch {
          break;
        }
      }
    }
    return { _raw_arguments: s, _parse_error: "Tool arguments were not valid JSON" };
  }
}

function mapModel(raw: any): ModelInfo {
  const id = String(raw.id);
  const ctxLen = raw.context_length ?? raw.context_window ?? raw.max_context_length ?? raw.top_provider?.context_length;
  const inputMods: unknown = raw.architecture?.input_modalities;
  const params: unknown = raw.supported_parameters;
  const info: ModelInfo = { id, label: typeof raw.name === "string" && raw.name ? raw.name : id };
  if (typeof ctxLen === "number") info.contextWindow = ctxLen;
  if (Array.isArray(inputMods)) info.supportsVision = inputMods.includes("image");
  if (Array.isArray(params)) info.supportsTools = params.includes("tools");
  return info;
}

const NON_CHAT = /(embed|whisper|tts|dall-e|davinci|babbage|moderation|transcribe|audio|realtime|image|sora|search-preview|computer-use|rerank|text-embedding)/i;

export function createOpenAICompatProvider(ctx: AppContext): Provider {
  async function listModels(account: AccountWithSecret): Promise<ModelInfo[]> {
    const baseUrl = baseUrlOf(account);
    try {
      const client = clientFor(account);
      const models: ModelInfo[] = [];
      for await (const raw of client.models.list({ timeout: 20_000 } as any)) {
        const info = mapModel(raw);
        if (!NON_CHAT.test(info.id)) models.push(info);
        if (models.length > 2000) break;
      }
      if (!models.length) return curatedModels(baseUrl);
      const curatedIds = curatedModels(baseUrl).map((c) => c.id);
      // curated (well-known, good for coding) first, then alphabetical
      models.sort((a, b) => {
        const ia = curatedIds.indexOf(a.id);
        const ib = curatedIds.indexOf(b.id);
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 1e9 : ia) - (ib === -1 ? 1e9 : ib);
        return a.id.localeCompare(b.id);
      });
      return models;
    } catch (e) {
      const curated = curatedModels(baseUrl);
      if (curated.length && httpStatusOf(e) !== 401) {
        ctx.log.debug(`openai-compat: /models failed for ${baseUrl}, using curated list: ${errorMessage(e)}`);
        return curated;
      }
      throw new Error(friendlyError(e, baseUrl));
    }
  }

  async function test(account: AccountWithSecret): Promise<{ ok: boolean; message?: string; email?: string }> {
    const baseUrl = baseUrlOf(account);
    if (!account.secret && !isLocal(baseUrl)) return { ok: false, message: "Chưa nhập API key." };
    const client = clientFor(account);
    let modelsErr: unknown = null;
    try {
      let n = 0;
      for await (const _ of client.models.list({ timeout: 20_000 } as any)) {
        if (++n >= 1000) break;
      }
      if (n > 0) return { ok: true, message: `Kết nối OK – ${n} model khả dụng tại ${baseUrl}` };
    } catch (e) {
      modelsErr = e;
      if (httpStatusOf(e) === 401 || httpStatusOf(e) === 403) return { ok: false, message: friendlyError(e, baseUrl) };
    }
    // some relays don't implement /models → try a 1-token completion
    const model = account.defaultModel || curatedModels(baseUrl)[0]?.id || account.models?.[0]?.id;
    if (!model) {
      return {
        ok: false,
        message: modelsErr
          ? `${friendlyError(modelsErr, baseUrl)} — Đặt "default model" cho tài khoản để kiểm tra bằng 1 lệnh chat.`
          : `Không có model nào tại ${baseUrl}. Đặt "default model" cho tài khoản.`,
      };
    }
    try {
      await client.chat.completions.create({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 } as any, { timeout: 30_000 });
      return { ok: true, message: `Kết nối OK (model ${model})` };
    } catch (e) {
      return { ok: false, message: friendlyError(e, baseUrl) };
    }
  }

  async function run(input: RunInput, onEvent: (e: ProviderEvent) => void): Promise<void> {
    const { account, signal } = input;
    const baseUrl = baseUrlOf(account);
    const opts = account.options ?? {};
    const client = clientFor(account);
    const { tools, nameMap, reverse } = toOpenAITools(input.tools ?? []);
    const isDeepSeek = /deepseek/i.test(baseUrl);
    const messages = toOpenAIMessages(input.system, input.history, nameMap, { replayReasoning: isDeepSeek });

    let text = "";
    let reasoning = "";
    const calls: Array<{ id: string; name: string; args: string }> = [];
    let finish: string | null = null;
    let usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd?: number } | null = null;
    let emitted = false;
    let streamUsage = opts.noStreamUsage !== "1";

    const newSplitter = () => new ThinkSplitter(
      (s) => {
        text += s;
        emitted = true;
        onEvent({ type: "text_delta", text: s });
      },
      (s) => {
        reasoning += s;
        emitted = true;
        onEvent({ type: "thinking_delta", text: s });
      },
    );
    let splitter = newSplitter();

    const buildBody = (): Record<string, unknown> => {
      const body: Record<string, unknown> = { model: input.model, messages, stream: true };
      if (streamUsage) body.stream_options = { include_usage: true };
      if (tools.length) {
        body.tools = tools;
        body.tool_choice = "auto";
      }
      const maxTokens = Number(opts.maxTokens);
      if (Number.isFinite(maxTokens) && maxTokens > 0) {
        if (/api\.openai\.com/.test(baseUrl)) body.max_completion_tokens = maxTokens;
        else body.max_tokens = maxTokens;
      }
      const temp = Number(opts.temperature);
      if (opts.temperature && Number.isFinite(temp)) body.temperature = temp;
      // a chat's effort goes to models known to reason; others would reject the field
      const reasons = !!opts.reasoningEffort || /(^|\/)(o\d|gpt-[5-9]|gpt-oss)/i.test(input.model);
      const effort = (reasons && input.effort && (input.effort === "max" ? "xhigh" : input.effort)) || opts.reasoningEffort;
      if (effort) {
        if (/openrouter\.ai/.test(baseUrl)) body.reasoning = { effort };
        else body.reasoning_effort = effort;
      }
      if (/openrouter\.ai/.test(baseUrl)) body.usage = { include: true };
      return body;
    };

    const finishWith = (stopReason: Extract<ProviderEvent, { type: "done" }>["stopReason"]) => {
      splitter.flush();
      const blocks: ProviderBlock[] = [];
      if (reasoning) blocks.push({ type: "raw", provider: "openai-compat", data: { reasoning } });
      if (text) blocks.push({ type: "text", text });
      const toolCalls: Array<{ id: string; name: string; input: unknown }> = [];
      if (stopReason !== "cancelled" && stopReason !== "error") {
        for (const c of calls) {
          if (!c.name) continue;
          const name = reverse.get(c.name) ?? c.name;
          toolCalls.push({ id: c.id, name, input: parseArgs(c.args) });
        }
      }
      for (const t of toolCalls) blocks.push({ type: "tool_use", id: t.id, name: t.name, input: t.input });
      for (const t of toolCalls) onEvent({ type: "tool_call", callId: t.id, name: t.name, input: t.input });
      if (blocks.length) onEvent({ type: "assistant_blocks", blocks });
      if (usage) onEvent({ type: "usage", usage });
      let reason = stopReason;
      if (reason === "end_turn" && toolCalls.length) reason = "tool_use";
      if (reason === "tool_use" && !toolCalls.length) reason = "end_turn";
      onEvent({ type: "done", stopReason: reason });
    };

    try {
      await withRetry(
        async (attempt) => {
          if (attempt > 0) {
            onEvent({ type: "activity", text: `Retrying request (attempt ${attempt + 1})…` });
            // nothing was emitted by the failed attempt (shouldRetry guarantees it) → reset its partial state
            splitter = newSplitter();
            calls.length = 0;
            finish = null;
            usage = null;
          }
          let stream: AsyncIterable<any>;
          try {
            stream = (await client.chat.completions.create(buildBody() as any, { signal })) as unknown as AsyncIterable<any>;
          } catch (e) {
            // relays that reject stream_options → retry once without it
            if (streamUsage && httpStatusOf(e) === 400 && /stream_options|include_usage/i.test(errorMessage(e))) {
              streamUsage = false;
              stream = (await client.chat.completions.create(buildBody() as any, { signal })) as unknown as AsyncIterable<any>;
            } else throw e;
          }
          for await (const chunk of stream) {
            if (chunk?.error) throw Object.assign(new Error(chunk.error.message ?? "stream error"), { status: chunk.error.code });
            if (chunk?.usage) {
              const u = chunk.usage;
              usage = {
                inputTokens: Number(u.prompt_tokens ?? u.input_tokens ?? 0),
                outputTokens: Number(u.completion_tokens ?? u.output_tokens ?? 0),
              };
              const cached = Number(u.prompt_tokens_details?.cached_tokens ?? 0);
              if (cached) usage.cachedTokens = cached;
              if (typeof u.cost === "number") usage.costUsd = u.cost;
            }
            const choice = chunk?.choices?.[0];
            if (!choice) continue;
            const delta = choice.delta ?? {};
            const r = delta.reasoning_content ?? delta.reasoning;
            if (typeof r === "string" && r) {
              reasoning += r;
              emitted = true;
              onEvent({ type: "thinking_delta", text: r });
            }
            if (typeof delta.content === "string" && delta.content) splitter.push(delta.content);
            if (typeof delta.refusal === "string" && delta.refusal) splitter.push(delta.refusal);
            if (Array.isArray(delta.tool_calls)) {
              for (let k = 0; k < delta.tool_calls.length; k++) {
                const tc = delta.tool_calls[k];
                let slot: { id: string; name: string; args: string } | undefined;
                if (typeof tc.index === "number") {
                  slot = calls[tc.index] ??= { id: "", name: "", args: "" };
                } else {
                  // providers that omit `index`: a new id (or first delta) starts a new call
                  slot = tc.id ? calls.find((c) => c.id === tc.id) : calls[calls.length - 1];
                  if (!slot) calls.push((slot = { id: "", name: "", args: "" }));
                }
                if (tc.id && !slot.id) slot.id = tc.id;
                if (tc.function?.name && !slot.name) slot.name = tc.function.name;
                if (typeof tc.function?.arguments === "string") slot.args += tc.function.arguments;
                else if (tc.function?.arguments && typeof tc.function.arguments === "object") slot.args = JSON.stringify(tc.function.arguments);
                if (!emitted) {
                  emitted = true;
                  onEvent({ type: "activity", text: `calling ${reverse.get(slot.name) ?? slot.name}…` });
                }
              }
            }
            if (choice.finish_reason) finish = choice.finish_reason;
          }
        },
        {
          retries: 4,
          signal,
          shouldRetry: () => !emitted, // can't replay a half-streamed answer
          onRetry: (err, attempt, delay) => ctx.log.warn(`openai-compat ${baseUrl}: retry ${attempt} in ${Math.round(delay)}ms – ${errorMessage(err)}`),
        },
      );
    } catch (e) {
      if (signal.aborted || isAbortError(e)) {
        finishWith("cancelled");
        return;
      }
      ctx.log.warn(`openai-compat run failed (${baseUrl}, model ${input.model}): ${errorMessage(e)}`);
      onEvent({ type: "error", message: friendlyError(e, baseUrl) });
      finishWith("error");
      return;
    }

    // fill missing call ids (some local servers omit them)
    calls.forEach((c, i) => {
      if (!c.id) c.id = `call_${Date.now().toString(36)}_${i}`;
    });
    const stop =
      finish === "length"
        ? "max_tokens"
        : finish === "content_filter"
          ? "refusal"
          : finish === "tool_calls" || finish === "function_call"
            ? "tool_use"
            : "end_turn";
    finishWith(stop);
  }

  return {
    info: {
      kind: "openai-compat",
      displayName: "OpenAI-compatible API",
      authModes: ["api-key"],
      description:
        "OpenAI hoặc bất kỳ API tương thích OpenAI (OpenRouter, DeepSeek, Groq, Together, xAI, Mistral, Fireworks, Ollama, LM Studio, proxy/relay mua ngoài). Nhập API key + base URL.",
      selfExecutesTools: false,
      supportsLogin: false,
    },
    listModels,
    test,
    run,
  };
}
