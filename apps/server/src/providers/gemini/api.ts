/**
 * Gemini API provider (kind "gemini-api"): Google AI Studio API key, optionally through a relay (baseUrl).
 * One streamed model call per `run`; HipIDE executes the tools (selfExecutesTools=false).
 */
import { randomUUID } from "node:crypto";
import { GoogleGenAI, FunctionCallingConfigMode, type Content, type FunctionDeclaration, type GenerateContentConfig, type Part } from "@google/genai";
import type { Effort, ModelInfo, Usage } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, ProviderMessage, RunInput } from "../types.ts";
import type { JsonSchema, ToolSpec } from "../../tools/types.ts";
import { errorMessage, isAbortError, withRetry } from "../util/retry.ts";

const KIND = "gemini-api" as const;
/** Prefix of call ids we generate ourselves (Gemini API usually returns function calls without ids). */
const LOCAL_CALL_PREFIX = "gcall_";
/** Documented escape hatch for function calls that were not produced by Gemini 3 (no thought signature available). */
const SKIP_SIGNATURE = "skip_thought_signature_validator";

export const GEMINI_FALLBACK_MODELS: ModelInfo[] = [
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (preview)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-3-flash-preview", label: "Gemini 3 Flash (preview)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-pro-latest", label: "Gemini Pro (latest)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-flash-latest", label: "Gemini Flash (latest)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
];

function clientFor(account: AccountWithSecret): GoogleGenAI {
  const apiKey = account.secret?.trim();
  if (!apiKey) throw new Error("Chưa có Gemini API key cho tài khoản này (missing API key).");
  const headers: Record<string, string> = {};
  // options.headers may carry extra relay headers as JSON: {"X-Foo":"bar"}
  const rawHeaders = account.options?.headers;
  if (rawHeaders) {
    try {
      const h = JSON.parse(rawHeaders) as Record<string, unknown>;
      for (const [k, v] of Object.entries(h)) if (typeof v === "string") headers[k] = v;
    } catch {
      /* ignore malformed headers */
    }
  }
  const baseUrl = account.baseUrl?.trim();
  const apiVersion = account.options?.apiVersion?.trim();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, "") } : {}),
      ...(apiVersion ? { apiVersion } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    },
  });
}

// ───────────────────────── JSON schema → Gemini parametersJsonSchema ─────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Keywords Gemini's `parametersJsonSchema` understands; everything else is stripped. */
const ALLOWED_KEYS = new Set([
  "type",
  "format",
  "title",
  "description",
  "enum",
  "items",
  "prefixItems",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "anyOf",
  "properties",
  "additionalProperties",
  "required",
  "propertyOrdering",
]);
const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

function resolveRef(ref: string, root: Obj): Obj | null {
  if (!ref.startsWith("#/")) return null;
  let cur: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    if (!isObj(cur)) return null;
    cur = cur[raw.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return isObj(cur) ? cur : null;
}

function cleanSchema(node: unknown, root: Obj, depth: number): Obj {
  if (!isObj(node) || depth > 24) return {};
  let src: Obj = node;
  if (typeof src.$ref === "string") {
    const target = resolveRef(src.$ref, root);
    const { $ref: _ignored, ...rest } = src;
    src = target ? { ...target, ...rest } : rest;
  }
  if (Array.isArray(src.allOf) && src.allOf.length) {
    // merge allOf (common in zod output) into a single object schema
    const merged: Obj = { ...src };
    delete merged.allOf;
    for (const part of src.allOf) {
      const p = cleanSchema(part, root, depth + 1);
      if (isObj(p.properties)) merged.properties = { ...(isObj(merged.properties) ? merged.properties : {}), ...p.properties };
      if (Array.isArray(p.required)) merged.required = [...new Set([...(Array.isArray(merged.required) ? merged.required : []), ...p.required])];
      for (const [k, v] of Object.entries(p)) if (!(k in merged)) merged[k] = v;
    }
    src = merged;
  }
  const out: Obj = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "oneOf" && Array.isArray(v)) {
      out.anyOf = v.map((s) => cleanSchema(s, root, depth + 1));
      continue;
    }
    if (k === "const") {
      out.enum = [v];
      continue;
    }
    if (!ALLOWED_KEYS.has(k)) continue;
    switch (k) {
      case "type": {
        const types = (Array.isArray(v) ? v : [v]).filter((t): t is string => typeof t === "string" && JSON_TYPES.has(t));
        if (types.length === 1) out.type = types[0];
        else if (types.length > 1) out.type = types;
        break;
      }
      case "properties": {
        if (!isObj(v)) break;
        const props: Obj = {};
        for (const [pk, pv] of Object.entries(v)) props[pk] = cleanSchema(pv, root, depth + 1);
        out.properties = props;
        break;
      }
      case "items":
        out.items = Array.isArray(v) ? cleanSchema(v[0], root, depth + 1) : cleanSchema(v, root, depth + 1);
        break;
      case "prefixItems":
      case "anyOf":
        if (Array.isArray(v)) out[k] = v.map((s) => cleanSchema(s, root, depth + 1));
        break;
      case "additionalProperties":
        if (typeof v === "boolean") out.additionalProperties = v;
        else if (isObj(v)) out.additionalProperties = cleanSchema(v, root, depth + 1);
        break;
      case "enum":
        if (Array.isArray(v)) out.enum = v.filter((e) => e === null || ["string", "number", "boolean"].includes(typeof e));
        break;
      case "required":
        if (Array.isArray(v)) out.required = v.filter((r) => typeof r === "string");
        break;
      default:
        out[k] = v;
    }
  }
  if (out.type === "array" && !out.items) out.items = {};
  if (Array.isArray(out.required) && isObj(out.properties)) {
    const props = out.properties;
    out.required = (out.required as string[]).filter((r) => r in props);
    if (!(out.required as string[]).length) delete out.required;
  }
  return out;
}

export function toGeminiParameters(schema: JsonSchema | null | undefined): Obj {
  const root: Obj = isObj(schema) ? schema : {};
  const cleaned = cleanSchema(root, root, 0);
  if (!cleaned.type) cleaned.type = "object";
  if (cleaned.type === "object" && !cleaned.properties) cleaned.properties = {};
  return cleaned;
}

/** Gemini: must start with a letter/underscore; a-z A-Z 0-9 _ . : - ; ≤ 128 chars. */
function geminiToolName(name: string): string {
  let n = name.replace(/[^a-zA-Z0-9_.:-]/g, "_");
  if (!/^[a-zA-Z_]/.test(n)) n = "_" + n;
  return n.slice(0, 128);
}

function buildTools(tools: ToolSpec[]): { decls: FunctionDeclaration[]; nameMap: Map<string, string> } {
  const nameMap = new Map<string, string>(); // gemini name → HipIDE name
  const decls: FunctionDeclaration[] = [];
  for (const t of tools) {
    let gname = geminiToolName(t.name);
    for (let i = 2; nameMap.has(gname); i++) gname = geminiToolName(`${t.name}_${i}`);
    nameMap.set(gname, t.name);
    decls.push({ name: gname, description: (t.description || t.name).slice(0, 4000), parametersJsonSchema: toGeminiParameters(t.inputSchema) });
  }
  return { decls, nameMap };
}

// ───────────────────────── history conversion ─────────────────────────

interface RawGeminiTurn {
  /** model parts exactly as streamed (incl. thoughtSignature), merged */
  parts: Part[];
}

function isRawGemini(b: ProviderBlock): b is { type: "raw"; provider: "gemini-api"; data: RawGeminiTurn } {
  return b.type === "raw" && b.provider === KIND && isObj(b.data) && Array.isArray((b.data as Obj).parts);
}

function toolResultPart(b: Extract<ProviderBlock, { type: "tool_result" }>, names: Map<string, string>, toGeminiName: (n: string) => string): Part {
  const name = toGeminiName(names.get(b.toolUseId) ?? "tool");
  const response = b.isError ? { error: b.content } : { output: b.content };
  return {
    functionResponse: {
      ...(b.toolUseId.startsWith(LOCAL_CALL_PREFIX) ? {} : { id: b.toolUseId }),
      name,
      response,
    },
  };
}

export function toGeminiContents(history: ProviderMessage[], toGeminiName: (n: string) => string = geminiToolName): Content[] {
  // callId → tool name (needed by functionResponse)
  const names = new Map<string, string>();
  for (const m of history) for (const b of m.content) if (b.type === "tool_use") names.set(b.id, b.name);

  const contents: Content[] = [];
  const push = (role: "user" | "model", parts: Part[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts = [...(last.parts ?? []), ...parts];
    else contents.push({ role, parts });
  };

  for (const m of history) {
    if (m.role === "assistant") {
      const raw = m.content.find(isRawGemini);
      if (raw) {
        // replay verbatim (keeps thought signatures); drop unsigned thought text to save tokens
        const parts = raw.data.parts.filter((p) => !(p.thought && !p.thoughtSignature && !p.functionCall));
        push("model", parts.length ? parts : [{ text: "" }]);
        continue;
      }
      const parts: Part[] = [];
      let firstCall = true;
      for (const b of m.content) {
        if (b.type === "text" && b.text) parts.push({ text: b.text });
        else if (b.type === "tool_use") {
          parts.push({
            functionCall: { ...(b.id.startsWith(LOCAL_CALL_PREFIX) ? {} : { id: b.id }), name: toGeminiName(b.name), args: isObj(b.input) ? b.input : {} },
            // history produced by another provider: Gemini 3 requires a signature on the first call of a step
            ...(firstCall ? { thoughtSignature: SKIP_SIGNATURE } : {}),
          });
          firstCall = false;
        } else if (b.type === "image") parts.push({ inlineData: { mimeType: b.mime, data: b.dataBase64 } });
      }
      push("model", parts);
      continue;
    }
    const parts: Part[] = [];
    // function responses must come first in the user turn that answers a model turn
    for (const b of m.content) if (b.type === "tool_result") parts.push(toolResultPart(b, names, toGeminiName));
    for (const b of m.content) {
      if (b.type === "text" && b.text) parts.push({ text: b.text });
      else if (b.type === "image") parts.push({ inlineData: { mimeType: b.mime, data: b.dataBase64 } });
    }
    push("user", parts);
  }
  if (!contents.length || contents[0].role !== "user") contents.unshift({ role: "user", parts: [{ text: "(start)" }] });
  return contents;
}

// ───────────────────────── model helpers ─────────────────────────

function supportsThinking(model: string): boolean {
  const m = model.toLowerCase();
  if (/gemma|embedding|imagen|tts|image|veo|lyria|aqa|transcribe/.test(m)) return false;
  return /gemini-(2\.5|[3-9]|\d{2})|gemini-(pro|flash)(-lite)?-latest|gemini-[a-z]+$/.test(m);
}

function thinkingConfigFor(account: AccountWithSecret, model: string, effort?: Effort | null): GenerateContentConfig["thinkingConfig"] | undefined {
  const opt = account.options ?? {};
  if (opt.thinking === "off") return undefined;
  if (!supportsThinking(model) && opt.thinking !== "on") return undefined;
  const cfg: NonNullable<GenerateContentConfig["thinkingConfig"]> = { includeThoughts: true };
  const level = opt.thinkingLevel?.trim().toUpperCase();
  if (effort) {
    // Gemini 3+ takes a level, 2.5 a token budget
    if (/gemini-2\.5/i.test(model)) cfg.thinkingBudget = { low: 1024, medium: 4096, high: 8192, xhigh: 16_384, max: 24_576 }[effort];
    else cfg.thinkingLevel = (effort === "low" ? "LOW" : "HIGH") as never;
    return cfg;
  }
  if (level) cfg.thinkingLevel = level as never;
  const budget = opt.thinkingBudget ? Number(opt.thinkingBudget) : NaN;
  if (Number.isFinite(budget)) cfg.thinkingBudget = budget;
  return cfg;
}

function toUsage(u: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; toolUsePromptTokenCount?: number } | undefined): Usage | null {
  if (!u) return null;
  return {
    inputTokens: (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
    outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    ...(u.cachedContentTokenCount ? { cachedTokens: u.cachedContentTokenCount } : {}),
  };
}

function isGenerateModel(m: { name?: string; supportedActions?: string[] }): boolean {
  const id = (m.name ?? "").replace(/^models\//, "").toLowerCase();
  if (!id) return false;
  if (m.supportedActions && !m.supportedActions.includes("generateContent")) return false;
  return !/embedding|imagen|veo|tts|aqa|lyria|native-audio|live|robotics|computer-use|transcribe|image-generation|nano-banana/.test(id);
}

// ───────────────────────── provider ─────────────────────────

export function createGeminiApiProvider(ctx: AppContext): Provider {
  return {
    info: {
      kind: KIND,
      displayName: "Google Gemini (API key)",
      authModes: ["api-key"],
      description: "Gemini API key từ Google AI Studio, hoặc relay bên thứ 3 tương thích Gemini (base URL tùy chỉnh).",
      selfExecutesTools: false,
      supportsLogin: false,
    },

    async listModels(account) {
      try {
        const ai = clientFor(account);
        const pager = await ai.models.list({ config: { pageSize: 200 } });
        const out: ModelInfo[] = [];
        const seen = new Set<string>();
        for await (const m of pager) {
          if (!isGenerateModel(m)) continue;
          const id = (m.name ?? "").replace(/^models\//, "");
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({
            id,
            label: m.displayName || id,
            contextWindow: m.inputTokenLimit,
            supportsTools: !/gemma/i.test(id),
            supportsVision: true,
          });
          if (out.length >= 400) break;
        }
        if (!out.length) return GEMINI_FALLBACK_MODELS;
        const rank = (id: string) => (/^gemini-/.test(id) ? 0 : 1);
        out.sort((a, b) => rank(a.id) - rank(b.id) || b.id.localeCompare(a.id, undefined, { numeric: true }));
        return out;
      } catch (err) {
        ctx.log.warn(`[gemini-api] listModels failed, using fallback list: ${errorMessage(err)}`);
        return GEMINI_FALLBACK_MODELS;
      }
    },

    async test(account) {
      try {
        const ai = clientFor(account);
        const pager = await ai.models.list({ config: { pageSize: 5 } });
        let n = 0;
        for await (const _m of pager) {
          n++;
          break;
        }
        return { ok: true, message: n ? "Kết nối Gemini API thành công." : "Kết nối được nhưng không thấy model nào." };
      } catch (err) {
        // some relays do not implement models.list: fall back to a tiny generation
        try {
          const ai = clientFor(account);
          const model = account.defaultModel || "gemini-2.5-flash";
          const r = await ai.models.generateContent({ model, contents: "ping", config: { maxOutputTokens: 8 } });
          void r;
          return { ok: true, message: `OK (${model})` };
        } catch (err2) {
          return { ok: false, message: errorMessage(err2) || errorMessage(err) };
        }
      }
    },

    async run(input: RunInput, onEvent: (e: ProviderEvent) => void) {
      const { signal } = input;
      let ai: GoogleGenAI;
      try {
        ai = clientFor(input.account);
      } catch (err) {
        onEvent({ type: "error", message: errorMessage(err) });
        onEvent({ type: "done", stopReason: "error" });
        return;
      }

      const { decls, nameMap } = buildTools(input.tools);
      const reverse = new Map<string, string>();
      for (const [g, h] of nameMap) reverse.set(h, g);
      const toGeminiName = (n: string) => reverse.get(n) ?? geminiToolName(n);
      const contents = toGeminiContents(input.history, toGeminiName);

      const maxOut = Number(input.account.options?.maxOutputTokens);
      const temperature = Number(input.account.options?.temperature);
      const config: GenerateContentConfig = {
        abortSignal: signal,
        ...(input.system.trim() ? { systemInstruction: input.system } : {}),
        ...(decls.length
          ? { tools: [{ functionDeclarations: decls }], toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.AUTO } } }
          : {}),
        ...(Number.isFinite(maxOut) && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
        ...(Number.isFinite(temperature) && input.account.options?.temperature ? { temperature } : {}),
      };
      const thinking = thinkingConfigFor(input.account, input.model, input.effort);
      if (thinking) config.thinkingConfig = thinking;

      const parts: Part[] = []; // merged model parts (replayed verbatim later)
      const calls: Array<{ callId: string; name: string; input: unknown }> = [];
      let usage: Usage | null = null;
      let finishReason: string | undefined;
      let emittedAnything = false;
      let blockReason: string | undefined;

      const appendPart = (p: Part) => {
        if (p.functionCall) {
          parts.push({ ...p });
          return;
        }
        if (typeof p.text === "string") {
          const last = parts[parts.length - 1];
          const sameKind = last && typeof last.text === "string" && !last.functionCall && !!last.thought === !!p.thought && !last.thoughtSignature;
          if (sameKind) {
            last.text += p.text;
            if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
          } else parts.push({ ...p });
          return;
        }
        if (p.thoughtSignature && Object.keys(p).length === 1) {
          // signature-only part: attach to the last part when possible
          const last = parts[parts.length - 1];
          if (last && !last.thoughtSignature) last.thoughtSignature = p.thoughtSignature;
          else parts.push({ ...p });
          return;
        }
        parts.push({ ...p });
      };

      const attempt = async () => {
        // a retry only happens when nothing reached the UI: drop partial state of the failed attempt
        parts.length = 0;
        calls.length = 0;
        finishReason = undefined;
        blockReason = undefined;
        const stream = await ai.models.generateContentStream({ model: input.model, contents, config });
        for await (const chunk of stream) {
          if (signal.aborted) break;
          if (chunk.usageMetadata) usage = toUsage(chunk.usageMetadata) ?? usage;
          if (chunk.promptFeedback?.blockReason) blockReason = String(chunk.promptFeedback.blockReason);
          const cand = chunk.candidates?.[0];
          if (!cand) continue;
          if (cand.finishReason) finishReason = String(cand.finishReason);
          for (const p of cand.content?.parts ?? []) {
            if (p.functionCall) {
              const callId = p.functionCall.id || `${LOCAL_CALL_PREFIX}${randomUUID().replace(/-/g, "").slice(0, 20)}`;
              appendPart({ ...p, functionCall: { ...p.functionCall } });
              const gname = p.functionCall.name ?? "";
              calls.push({ callId, name: nameMap.get(gname) ?? gname, input: p.functionCall.args ?? {} });
              emittedAnything = true;
              continue;
            }
            if (typeof p.text === "string" && p.text) {
              emittedAnything = true;
              onEvent(p.thought ? { type: "thinking_delta", text: p.text } : { type: "text_delta", text: p.text });
            } else if (p.inlineData?.data) {
              emittedAnything = true;
            }
            appendPart(p);
          }
        }
      };

      try {
        await withRetry(attempt, {
          retries: 3,
          signal,
          // never retry once output reached the UI (would duplicate text)
          shouldRetry: () => !emittedAnything,
          onRetry: (err, n, delay) => {
            onEvent({ type: "activity", text: `Gemini bận, thử lại lần ${n} sau ${Math.round(delay / 1000)}s…` });
            ctx.log.warn(`[gemini-api] retry ${n}: ${errorMessage(err)}`);
          },
        });
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          if (usage) onEvent({ type: "usage", usage });
          onEvent({ type: "done", stopReason: "cancelled" });
          return;
        }
        onEvent({ type: "error", message: `Gemini: ${errorMessage(err)}` });
        onEvent({ type: "done", stopReason: "error" });
        return;
      }

      if (signal.aborted) {
        if (usage) onEvent({ type: "usage", usage });
        onEvent({ type: "done", stopReason: "cancelled" });
        return;
      }

      // tool calls: emit after the stream so args are complete
      for (const c of calls) onEvent({ type: "tool_call", callId: c.callId, name: c.name, input: c.input });

      // assistant blocks: raw (verbatim replay with signatures) + portable text/tool_use for other providers
      const blocks: ProviderBlock[] = [];
      if (parts.length) blocks.push({ type: "raw", provider: KIND, data: { parts } satisfies RawGeminiTurn });
      const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");
      if (text) blocks.push({ type: "text", text });
      for (const c of calls) blocks.push({ type: "tool_use", id: c.callId, name: c.name, input: c.input });
      if (blocks.length) onEvent({ type: "assistant_blocks", blocks });
      if (usage) onEvent({ type: "usage", usage });

      if (blockReason && !parts.length) {
        onEvent({ type: "error", message: `Gemini đã chặn yêu cầu (${blockReason}).` });
        onEvent({ type: "done", stopReason: "refusal" });
        return;
      }
      if (calls.length) return onEvent({ type: "done", stopReason: "tool_use" });
      switch (finishReason) {
        case "MAX_TOKENS":
          return onEvent({ type: "done", stopReason: "max_tokens" });
        case "SAFETY":
        case "RECITATION":
        case "BLOCKLIST":
        case "PROHIBITED_CONTENT":
        case "SPII":
        case "IMAGE_SAFETY":
        case "IMAGE_PROHIBITED_CONTENT":
          if (!text) onEvent({ type: "error", message: `Gemini dừng vì bộ lọc an toàn (${finishReason}).` });
          return onEvent({ type: "done", stopReason: "refusal" });
        case "MALFORMED_FUNCTION_CALL":
          onEvent({ type: "error", message: "Gemini trả về lời gọi tool không hợp lệ (MALFORMED_FUNCTION_CALL). Hãy thử lại." });
          return onEvent({ type: "done", stopReason: "error" });
        default:
          return onEvent({ type: "done", stopReason: "end_turn" });
      }
    },
  };
}
