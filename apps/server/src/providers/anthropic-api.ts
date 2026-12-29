/**
 * Anthropic API provider (api-key). One streamed Messages API call per `run`; HipIDE executes tools.
 *
 * Account options (all optional, strings):
 *   effort        low | medium | high | xhigh | max     (default "high")
 *   maxTokens     output token cap                       (default 64000)
 *   thinking      summarized | omitted | off             (default "summarized"; "off" omits the param)
 *   fallbacks     off                                    (disable server-side refusal fallbacks)
 *   enableBetas   "true" to send beta-only params (fallbacks, eager tool streaming) to a non-Anthropic baseUrl
 *   authMode      bearer                                 (relays wanting `Authorization: Bearer <key>` instead of x-api-key)
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ModelInfo } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, RunInput } from "./types.ts";
import {
  ANTHROPIC_MODELS,
  DEFAULT_ANTHROPIC_MODEL,
  computeCostUsd,
  supportsAdaptiveThinking,
  supportsEffort,
  supportsFallbacks,
} from "./anthropic/models.ts";
import { addHistoryCacheBreakpoint, toAnthropicMessages, toAnthropicTools, validateToolInput } from "./anthropic/convert.ts";

const KIND = "anthropic-api" as const;
const DEFAULT_MAX_TOKENS = 64_000;
const MAX_PAUSE_RESUMES = 5;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
/**
 * Tool name used for a `tool_call` whose input was truncated or failed schema validation.
 * No such tool exists, so the orchestrator answers it with an is_error tool_result (matched by
 * callId = the original tool_use id) and the real tool is never run with broken input.
 */
export const INVALID_TOOL_CALL = "__invalid_tool_input";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
type StopReason = Extract<ProviderEvent, { type: "done" }>["stopReason"];

// ───────────────────────── client helpers ─────────────────────────

function isFirstParty(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "anthropic.com" || host.endsWith(".anthropic.com");
  } catch {
    return false;
  }
}

function makeClient(account: AccountWithSecret): Anthropic {
  const key = account.secret?.trim();
  if (!key) throw new Error("No API key stored for this account. Add an Anthropic API key (sk-ant-...) in Settings → Accounts.");
  const baseURL = account.baseUrl?.trim() ? account.baseUrl.trim().replace(/\/+$/, "") : undefined;
  const bearer = account.options?.authMode === "bearer";
  return new Anthropic({
    ...(bearer ? { authToken: key, apiKey: null } : { apiKey: key }),
    baseURL,
    maxRetries: 3,
    timeout: 15 * 60 * 1000,
  });
}

function describeError(err: unknown, model: string, account: AccountWithSecret): string {
  const where = account.baseUrl ? ` (${account.baseUrl})` : "";
  const detail = (e: Anthropic.APIError) => {
    const body = e.error as { error?: { message?: string } } | undefined;
    return body?.error?.message || e.message;
  };
  if (err instanceof Anthropic.APIUserAbortError) return "Request cancelled.";
  if (err instanceof Anthropic.AuthenticationError)
    return `Anthropic API key rejected (401)${where}. Check the key in Settings → Accounts – it may be revoked or mistyped.`;
  if (err instanceof Anthropic.PermissionDeniedError)
    return `Permission denied (403)${where}: ${detail(err)}. The key may not have access to ${model} or this workspace.`;
  if (err instanceof Anthropic.NotFoundError)
    return `Not found (404)${where}: ${detail(err)}. The model "${model}" may not exist on this endpoint – pick another model or refresh the model list.`;
  if (err instanceof Anthropic.PaymentRequiredError)
    return `Billing problem (402)${where}: ${detail(err)}. Add credits / check the plan of this API account.`;
  if (err instanceof Anthropic.RateLimitError) {
    const ra = err.headers?.get("retry-after");
    return `Rate limited (429)${where}${ra ? ` – retry after ${ra}s` : ""}. Reduce parallel agents or use another account. ${detail(err)}`;
  }
  if (err instanceof Anthropic.ContentTooLargeError)
    return `Request too large (413): ${detail(err)}. Remove large attachments or start a new thread.`;
  if (err instanceof Anthropic.BadRequestError) return `Invalid request (400): ${detail(err)}`;
  if (err instanceof Anthropic.OverloadedError)
    return `Anthropic API is overloaded (529) – retries were exhausted. Try again in a moment or switch model.`;
  if (err instanceof Anthropic.InternalServerError) return `Anthropic server error (${err.status}): ${detail(err)}. Try again shortly.`;
  if (err instanceof Anthropic.APIConnectionTimeoutError) return `Request to the Anthropic API timed out${where}.`;
  if (err instanceof Anthropic.APIConnectionError)
    return `Cannot reach the Anthropic API${where}: ${err.message}. Check network / proxy / base URL.`;
  if (err instanceof Anthropic.APIError) return `Anthropic API error ${err.status ?? ""}: ${detail(err)}`.trim();
  return err instanceof Error ? err.message : String(err);
}

/** 400 raised when replayed thinking blocks no longer match their conversation / model ("preserved thinking"). */
const THINKING_BINDING_ERROR = /signature.*thinking|thinking.*signature|bound to a different (conversation|model)|redacted_thinking/i;

/**
 * Remove every thinking / redacted_thinking block (and the fallback markers that only validate them)
 * from the history; text and tool_use blocks stay. One-time recovery, per the API docs.
 */
function stripReplayedThinking(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const drop = new Set(["thinking", "redacted_thinking", "fallback"]);
  return messages.map((m) => {
    if (typeof m.content === "string") return m;
    const content = m.content.filter((b) => !drop.has((b as { type: string }).type));
    return { ...m, content: content.length ? content : [{ type: "text" as const, text: "(continued)" }] } as Anthropic.MessageParam;
  });
}

// ───────────────────────── stream accumulation ─────────────────────────

type Acc =
  | { kind: "text"; text: string }
  | { kind: "thinking"; thinking: string; signature: string }
  | { kind: "tool"; id: string; name: string; json: string; initial: unknown }
  | { kind: "raw"; data: Record<string, unknown> };

interface UsageAcc {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface TurnResult {
  blocks: Acc[];
  stopReason: string | null;
  stopDetails: { category?: string | null; explanation?: string | null } | null;
  model: string;
  usage: UsageAcc;
}

/** Minimal structural view of stream events shared by the GA and beta streams. */
interface LooseEvent {
  type: string;
  index?: number;
  message?: { model?: string; usage?: Partial<Record<string, number | null>> };
  content_block?: Record<string, unknown> & { type: string };
  delta?: Record<string, unknown> & { type?: string };
  usage?: Partial<Record<string, number | null>>;
}

function accToParam(a: Acc): Anthropic.ContentBlockParam {
  switch (a.kind) {
    case "text":
      return { type: "text", text: a.text };
    case "thinking":
      return { type: "thinking", thinking: a.thinking, signature: a.signature };
    case "tool":
      return { type: "tool_use", id: a.id, name: a.name, input: parseToolJson(a).value ?? {} };
    case "raw":
      return a.data as unknown as Anthropic.ContentBlockParam;
  }
}

function parseToolJson(a: Extract<Acc, { kind: "tool" }>): { value?: Record<string, unknown>; error?: string } {
  const src = a.json.trim();
  if (!src) {
    const init = a.initial;
    return { value: init && typeof init === "object" && !Array.isArray(init) ? (init as Record<string, unknown>) : {} };
  }
  try {
    const v = JSON.parse(src);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "tool input is not a JSON object" };
    return { value: v as Record<string, unknown> };
  } catch (e) {
    return { error: `invalid JSON (${(e as Error).message})` };
  }
}

// ───────────────────────── provider ─────────────────────────

export function createAnthropicApiProvider(ctx: AppContext): Provider {
  const log = ctx.log;

  async function streamTurn(
    client: Anthropic,
    params: Anthropic.MessageCreateParamsNonStreaming,
    useFallbacks: boolean,
    signal: AbortSignal,
    onEvent: (e: ProviderEvent) => void,
  ): Promise<TurnResult> {
    const result: TurnResult = {
      blocks: [],
      stopReason: null,
      stopDetails: null,
      model: params.model,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const stream: AsyncIterable<unknown> = useFallbacks
      ? client.beta.messages.stream(
          { ...(params as unknown as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming), betas: [FALLBACK_BETA], fallbacks: "default" },
          { signal },
        )
      : client.messages.stream(params, { signal });

    const applyUsage = (u: Partial<Record<string, number | null>> | undefined) => {
      if (!u) return;
      if (typeof u.input_tokens === "number") result.usage.input = u.input_tokens;
      if (typeof u.output_tokens === "number") result.usage.output = u.output_tokens;
      if (typeof u.cache_read_input_tokens === "number") result.usage.cacheRead = u.cache_read_input_tokens;
      if (typeof u.cache_creation_input_tokens === "number") result.usage.cacheWrite = u.cache_creation_input_tokens;
    };

    for await (const raw of stream) {
      const ev = raw as LooseEvent;
      switch (ev.type) {
        case "message_start":
          if (ev.message?.model) result.model = ev.message.model;
          applyUsage(ev.message?.usage);
          break;
        case "content_block_start": {
          const cb = ev.content_block!;
          const idx = ev.index ?? result.blocks.length;
          let acc: Acc;
          if (cb.type === "text") {
            acc = { kind: "text", text: String(cb.text ?? "") };
            if (acc.text) onEvent({ type: "text_delta", text: acc.text });
          } else if (cb.type === "thinking") {
            acc = { kind: "thinking", thinking: String(cb.thinking ?? ""), signature: String(cb.signature ?? "") };
            if (acc.thinking) onEvent({ type: "thinking_delta", text: acc.thinking });
          } else if (cb.type === "tool_use") {
            acc = { kind: "tool", id: String(cb.id), name: String(cb.name), json: "", initial: cb.input };
            onEvent({ type: "activity", text: `calling ${String(cb.name)}…` });
          } else {
            // redacted_thinking, fallback markers, server tool blocks… replay verbatim
            acc = { kind: "raw", data: { ...cb } };
            if (cb.type === "fallback") {
              const from = (cb.from as { model?: string } | undefined)?.model;
              const to = (cb.to as { model?: string } | undefined)?.model;
              onEvent({ type: "activity", text: `${from ?? "model"} declined – continuing on ${to ?? "fallback model"}` });
            }
          }
          result.blocks[idx] = acc;
          break;
        }
        case "content_block_delta": {
          const acc = result.blocks[ev.index ?? -1];
          const d = ev.delta ?? {};
          if (!acc) break;
          if (d.type === "text_delta" && acc.kind === "text") {
            const t = String(d.text ?? "");
            acc.text += t;
            if (t) onEvent({ type: "text_delta", text: t });
          } else if (d.type === "thinking_delta" && acc.kind === "thinking") {
            const t = String(d.thinking ?? "");
            acc.thinking += t;
            if (t) onEvent({ type: "thinking_delta", text: t });
          } else if (d.type === "signature_delta" && acc.kind === "thinking") {
            acc.signature = String(d.signature ?? "");
          } else if (d.type === "input_json_delta" && acc.kind === "tool") {
            acc.json += String(d.partial_json ?? "");
          }
          break;
        }
        case "message_delta": {
          const d = (ev.delta ?? {}) as { stop_reason?: string | null; stop_details?: TurnResult["stopDetails"] };
          if (d.stop_reason !== undefined) result.stopReason = d.stop_reason;
          if (d.stop_details !== undefined) result.stopDetails = d.stop_details;
          applyUsage(ev.usage);
          break;
        }
        default:
          break;
      }
    }
    result.blocks = result.blocks.filter(Boolean);
    return result;
  }

  async function run(input: RunInput, onEvent: (e: ProviderEvent) => void): Promise<void> {
    const { account, signal } = input;
    const model = input.model || account.defaultModel || DEFAULT_ANTHROPIC_MODEL;
    const opts = account.options ?? {};
    let finished = false;
    const done = (stopReason: StopReason) => {
      if (finished) return;
      finished = true;
      onEvent({ type: "done", stopReason });
    };

    if (signal.aborted) return done("cancelled");

    let client: Anthropic;
    try {
      client = makeClient(account);
    } catch (e) {
      onEvent({ type: "error", message: (e as Error).message });
      return done("error");
    }

    const betasOk = isFirstParty(account.baseUrl) || opts.enableBetas === "true";
    const adaptive = supportsAdaptiveThinking(model);
    const thinkingOpt = (opts.thinking ?? "summarized").toLowerCase();
    const effort = (input.effort ?? (EFFORTS.has(opts.effort ?? "") ? opts.effort : "high")) as Effort;
    const maxTokensOpt = Number.parseInt(opts.maxTokens ?? "", 10);
    const maxTokens = Number.isFinite(maxTokensOpt) && maxTokensOpt > 0 ? maxTokensOpt : DEFAULT_MAX_TOKENS;
    let useFallbacks = betasOk && opts.fallbacks !== "off" && supportsFallbacks(model);

    const messages = toAnthropicMessages(input.history);
    addHistoryCacheBreakpoint(messages);
    const tools = toAnthropicTools(input.tools, betasOk);
    const toolSchemas = new Map(input.tools.map((t) => [t.name, t.inputSchema]));

    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: maxTokens,
      messages,
      ...(input.system.trim()
        ? { system: [{ type: "text" as const, text: input.system, cache_control: { type: "ephemeral" as const } }] }
        : {}),
      ...(tools.length ? { tools, tool_choice: { type: "auto" as const } } : {}),
      ...(adaptive && thinkingOpt !== "off"
        ? { thinking: { type: "adaptive" as const, display: thinkingOpt === "omitted" ? ("omitted" as const) : ("summarized" as const) } }
        : {}),
      ...(supportsEffort(model) ? { output_config: { effort } } : {}),
    };

    const all: Acc[] = [];
    const usage: UsageAcc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let costUsd: number | undefined = 0;
    let last: TurnResult | null = null;
    let strippedThinking = false;

    try {
      for (let resume = 0; ; resume++) {
        let turn: TurnResult | null = null;
        // 400s are decided before any output, so a recovery retry never duplicates streamed deltas.
        for (let attempt = 0; !turn; attempt++) {
          try {
            turn = await streamTurn(client, params, useFallbacks, signal, onEvent);
          } catch (err) {
            if (!(err instanceof Anthropic.BadRequestError) || attempt >= 2) throw err;
            const msg = err.message;
            if (!strippedThinking && THINKING_BINDING_ERROR.test(msg)) {
              // Replayed thinking is bound to the system prompt / tools / earlier turns, which HipIDE may
              // rebuild between runs (roster, links, model switch). Documented recovery: strip thinking, retry once.
              log.warn(`[anthropic-api] replayed thinking rejected for ${model}, retrying without it: ${msg}`);
              params.messages = stripReplayedThinking(params.messages);
              strippedThinking = true;
            } else if (useFallbacks && /fallback/i.test(msg)) {
              // Some keys/orgs/models may reject the fallbacks beta: retry once without it.
              log.warn(`[anthropic-api] fallbacks rejected for ${model}, retrying without: ${msg}`);
              useFallbacks = false;
            } else throw err;
          }
        }
        last = turn;
        all.push(...turn.blocks);
        usage.input += turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite;
        usage.output += turn.usage.output;
        usage.cacheRead += turn.usage.cacheRead;
        const c = computeCostUsd(turn.model, turn.usage);
        costUsd = c === undefined || costUsd === undefined ? undefined : costUsd + c;

        if (turn.stopReason !== "pause_turn") break;
        if (resume >= MAX_PAUSE_RESUMES) {
          onEvent({ type: "error", message: `Turn still paused after ${MAX_PAUSE_RESUMES} resumes – stopping.` });
          break;
        }
        // resume: append the paused response unchanged, no extra user message
        params.messages = [...params.messages, { role: "assistant", content: turn.blocks.map(accToParam) }];
      }
    } catch (err) {
      if (signal.aborted || err instanceof Anthropic.APIUserAbortError) return done("cancelled");
      const message = describeError(err, model, account);
      log.warn(`[anthropic-api] run failed (${model}): ${message}`);
      onEvent({ type: "error", message });
      return done("error");
    }

    if (signal.aborted) return done("cancelled");
    onEvent({
      type: "usage",
      usage: { inputTokens: usage.input, outputTokens: usage.output, cachedTokens: usage.cacheRead, ...(costUsd !== undefined ? { costUsd } : {}) },
    });

    const stop = last?.stopReason ?? "end_turn";

    // ── refusal: discard partial tool calls / reasoning; keep any visible text only ──
    if (stop === "refusal") {
      const cat = last?.stopDetails?.category;
      const expl = last?.stopDetails?.explanation;
      onEvent({
        type: "assistant_blocks",
        blocks: all.filter((a): a is Extract<Acc, { kind: "text" }> => a.kind === "text" && !!a.text.trim()).map((a) => ({ type: "text", text: a.text })),
      });
      onEvent({
        type: "error",
        message:
          `Claude (${last?.model ?? model}) declined this request${cat ? ` [category: ${cat}]` : ""}.` +
          (expl ? ` ${expl}` : "") +
          (useFallbacks ? " Server-side fallback models also declined." : "") +
          " Rephrase the request or switch to another model.",
      });
      return done("refusal");
    }

    // ── fallback echo rule: before the last `fallback` marker drop thinking / tool_use / unknown blocks ──
    const lastFallback = all.map((a) => a.kind === "raw" && a.data.type === "fallback").lastIndexOf(true);
    const kept = all.filter((a, i) => {
      if (i >= lastFallback) return true;
      if (a.kind === "text") return true;
      return false;
    });

    // ── tool calls: strict JSON parse + schema validation; truncated input is never executed ──
    const toolAccs = kept.filter((a): a is Extract<Acc, { kind: "tool" }> => a.kind === "tool");
    const truncatedId = stop === "max_tokens" && toolAccs.length ? toolAccs[toolAccs.length - 1]!.id : null;
    const calls: Array<{ callId: string; name: string; input: unknown }> = [];
    const blocks: ProviderBlock[] = [];
    for (const a of kept) {
      if (a.kind === "text") {
        if (a.text) blocks.push({ type: "text", text: a.text });
      } else if (a.kind === "thinking") {
        blocks.push({ type: "raw", provider: KIND, data: { type: "thinking", thinking: a.thinking, signature: a.signature } });
      } else if (a.kind === "raw") {
        blocks.push({ type: "raw", provider: KIND, data: a.data });
      } else {
        const parsed = parseToolJson(a);
        let error = parsed.error ?? null;
        if (!error && a.id === truncatedId) error = `output hit max_tokens (${maxTokens}) while writing this tool input, so it is truncated`;
        if (!error) error = validateToolInput(parsed.value, toolSchemas.get(a.name));
        blocks.push({ type: "tool_use", id: a.id, name: a.name, input: parsed.value ?? {} });
        if (error) {
          calls.push({
            callId: a.id,
            name: INVALID_TOOL_CALL,
            input: {
              tool: a.name,
              error: `Tool "${a.name}" was NOT run: ${error}. Call it again with complete, valid JSON input` +
                (a.id === truncatedId ? " – split large content into several smaller calls." : "."),
              INVALID_JSON: a.json.slice(0, 2000),
            },
          });
        } else calls.push({ callId: a.id, name: a.name, input: parsed.value });
      }
    }

    onEvent({ type: "assistant_blocks", blocks });
    for (const c of calls) onEvent({ type: "tool_call", ...c });

    if (stop === "model_context_window_exceeded") {
      onEvent({ type: "error", message: `The conversation exceeded ${model}'s context window. Start a new thread or remove large attachments.` });
    }
    if (calls.length) return done("tool_use");
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") return done("max_tokens");
    return done("end_turn");
  }

  async function listModels(account: AccountWithSecret): Promise<ModelInfo[]> {
    try {
      const client = makeClient(account);
      const out: ModelInfo[] = [];
      for await (const m of client.models.list({ limit: 100 })) {
        if (m.lifecycle === "retired") continue;
        const caps = m.capabilities as unknown as { image_input?: { supported?: boolean } } | null;
        out.push({
          id: m.id,
          label: m.display_name || m.id,
          ...(m.max_input_tokens ? { contextWindow: m.max_input_tokens } : {}),
          supportsTools: true,
          supportsVision: caps?.image_input?.supported ?? true,
        });
        if (out.length >= 300) break;
      }
      if (out.length) return out;
    } catch (err) {
      log.debug(`[anthropic-api] models.list failed, using built-in list: ${describeError(err, "", account)}`);
    }
    return ANTHROPIC_MODELS.map((m) => ({ ...m }));
  }

  async function test(account: AccountWithSecret): Promise<{ ok: boolean; message?: string }> {
    let client: Anthropic;
    try {
      client = makeClient(account);
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
    const endpoint = account.baseUrl ? ` via ${account.baseUrl}` : "";
    try {
      const page = await client.models.list({ limit: 1 });
      const first = page.data[0]?.id;
      return { ok: true, message: `Connected to Anthropic API${endpoint}${first ? ` (e.g. ${first})` : ""}.` };
    } catch (err) {
      // Many relays don't implement /v1/models: fall back to a minimal (16-token) request.
      const recoverable = err instanceof Anthropic.NotFoundError || err instanceof Anthropic.PermissionDeniedError;
      if (!recoverable) return { ok: false, message: describeError(err, "", account) };
    }
    const model = account.defaultModel || DEFAULT_ANTHROPIC_MODEL;
    try {
      await client.messages.create({
        model,
        max_tokens: 16,
        messages: [{ role: "user", content: "ping" }],
        ...(supportsEffort(model) ? { output_config: { effort: "low" as const } } : {}),
      });
      return { ok: true, message: `Connected${endpoint} – ${model} responded.` };
    } catch (err) {
      return { ok: false, message: describeError(err, model, account) };
    }
  }

  return {
    info: {
      kind: KIND,
      displayName: "Anthropic API",
      authModes: ["api-key"],
      description:
        "Claude models via an Anthropic API key (console.anthropic.com) or any Anthropic-compatible relay with a custom base URL. Streaming, adaptive thinking, prompt caching, tool use.",
      selfExecutesTools: false,
      supportsLogin: false,
    },
    listModels,
    test,
    run: async (input, onEvent) => {
      try {
        await run(input, onEvent);
      } catch (err) {
        // never let a provider bug crash the orchestrator
        log.error(`[anthropic-api] unexpected failure: ${(err as Error)?.stack ?? String(err)}`);
        onEvent({ type: "error", message: `Anthropic provider error: ${(err as Error)?.message ?? String(err)}` });
        onEvent({ type: "done", stopReason: input.signal.aborted ? "cancelled" : "error" });
      }
    },
  };
}
