/**
 * ProviderMessage ↔ Anthropic MessageParam conversion, tool conversion and tool-input validation.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { ProviderBlock, ProviderMessage } from "../types.ts";
import type { JsonSchema, ToolSpec } from "../../tools/types.ts";
import { sanitizeJsonSchema } from "../util/json-schema.ts";

type MessageParam = Anthropic.MessageParam;
type ContentBlockParam = Anthropic.ContentBlockParam;

const PROVIDER = "anthropic-api";
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const CACHEABLE_EXCLUDED = new Set(["thinking", "redacted_thinking", "fallback"]);

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function blockToParam(b: ProviderBlock, role: "user" | "assistant"): ContentBlockParam | null {
  switch (b.type) {
    case "text":
      // the API rejects empty text blocks
      return b.text.trim() ? { type: "text", text: b.text } : null;
    case "image": {
      const mime = b.mime === "image/jpg" ? "image/jpeg" : b.mime;
      if (!IMAGE_MIMES.has(mime) || role !== "user") {
        return { type: "text", text: `[image omitted: unsupported type ${b.mime}]` };
      }
      return {
        type: "image",
        source: { type: "base64", media_type: mime as "image/png", data: b.dataBase64 },
      };
    }
    case "tool_use":
      return {
        type: "tool_use",
        id: b.id,
        name: b.name,
        input: isObj(b.input) ? b.input : {},
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: b.toolUseId,
        content: b.content || (b.isError ? "Error (no output)" : "(no output)"),
        ...(b.isError ? { is_error: true } : {}),
      };
    case "raw":
      // only our own blocks (thinking / redacted_thinking / fallback ...) replay verbatim;
      // other providers' opaque blocks are meaningless here.
      if (b.provider !== PROVIDER || !isObj(b.data) || typeof b.data.type !== "string") return null;
      return b.data as unknown as ContentBlockParam;
  }
}

/**
 * Convert HipIDE history into a valid Anthropic `messages` array:
 *  - first message is a user turn; last message is a user turn (no assistant prefill)
 *  - tool_result blocks lead their user message
 *  - every assistant tool_use is answered by a tool_result in the next user message (synthesised
 *    as an error if the run was interrupted); orphan tool_results become text.
 */
export function toAnthropicMessages(history: ProviderMessage[]): MessageParam[] {
  const raw: Array<{ role: "user" | "assistant"; content: ContentBlockParam[] }> = [];
  for (const m of history) {
    const content = m.content.map((b) => blockToParam(b, m.role)).filter((x): x is ContentBlockParam => x !== null);
    if (!content.length) continue;
    const prev = raw[raw.length - 1];
    if (prev && prev.role === m.role) prev.content.push(...content);
    else raw.push({ role: m.role, content });
  }

  const out: MessageParam[] = [];
  for (let i = 0; i < raw.length; i++) {
    const msg = raw[i]!;
    if (msg.role === "assistant") {
      if (!out.length) out.push({ role: "user", content: "(conversation continues)" });
      out.push({ role: "assistant", content: msg.content });
      const toolIds = msg.content.filter((c) => c.type === "tool_use").map((c) => (c as Anthropic.ToolUseBlockParam).id);
      if (toolIds.length) {
        const next = raw[i + 1];
        const answered = new Set(
          next && next.role === "user"
            ? next.content.filter((c) => c.type === "tool_result").map((c) => (c as Anthropic.ToolResultBlockParam).tool_use_id)
            : [],
        );
        const missing: ContentBlockParam[] = toolIds
          .filter((id) => !answered.has(id))
          .map((id) => ({ type: "tool_result", tool_use_id: id, content: "Tool call was interrupted before it produced a result.", is_error: true }));
        if (missing.length) {
          if (next && next.role === "user") next.content.unshift(...missing);
          else raw.splice(i + 1, 0, { role: "user", content: missing });
        }
      }
      continue;
    }
    // user message: keep only tool_results that answer the immediately preceding assistant turn
    const prevAssistant = out[out.length - 1];
    const validIds = new Set(
      prevAssistant && prevAssistant.role === "assistant" && Array.isArray(prevAssistant.content)
        ? prevAssistant.content.filter((c) => c.type === "tool_use").map((c) => (c as Anthropic.ToolUseBlockParam).id)
        : [],
    );
    const results: ContentBlockParam[] = [];
    const others: ContentBlockParam[] = [];
    for (const c of msg.content) {
      if (c.type === "tool_result") {
        if (validIds.has(c.tool_use_id)) results.push(c);
        else {
          const text = typeof c.content === "string" ? c.content : JSON.stringify(c.content);
          others.push({ type: "text", text: `[earlier tool result${c.is_error ? " (error)" : ""}]\n${text}` });
        }
      } else others.push(c);
    }
    out.push({ role: "user", content: [...results, ...others] });
  }

  if (!out.length) out.push({ role: "user", content: "Hello" });
  if (out[out.length - 1]!.role === "assistant") out.push({ role: "user", content: "Continue." });
  return out;
}

/** Rolling prompt-cache breakpoint on the last cacheable block of the last message. */
export function addHistoryCacheBreakpoint(messages: MessageParam[]): void {
  const last = messages[messages.length - 1];
  if (!last) return;
  if (typeof last.content === "string") {
    last.content = [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }];
    return;
  }
  for (let i = last.content.length - 1; i >= 0; i--) {
    const b = last.content[i] as ContentBlockParam & { cache_control?: unknown };
    if (CACHEABLE_EXCLUDED.has(b.type)) continue;
    last.content[i] = { ...b, cache_control: { type: "ephemeral" } } as ContentBlockParam;
    return;
  }
}

export function toAnthropicTools(tools: ToolSpec[], eager: boolean): Anthropic.Tool[] {
  const out: Anthropic.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: sanitizeJsonSchema(t.inputSchema, { target: "anthropic" }) as Anthropic.Tool.InputSchema,
    ...(eager ? { eager_input_streaming: true } : {}),
  }));
  if (out.length) out[out.length - 1] = { ...out[out.length - 1]!, cache_control: { type: "ephemeral" } };
  return out;
}

// ───────────────────────── tool input validation ─────────────────────────

function typeOk(value: unknown, type: unknown): boolean {
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => {
    switch (t) {
      case "string":
        return typeof value === "string";
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "integer":
        return typeof value === "number" && Number.isInteger(value);
      case "boolean":
        return typeof value === "boolean";
      case "array":
        return Array.isArray(value);
      case "object":
        return isObj(value);
      case "null":
        return value === null;
      default:
        return true; // unknown / absent type constraint
    }
  });
}

/**
 * Shallow schema check (root object, required keys, top-level property types and enums).
 * Returns an error string, or null when the input looks valid.
 */
export function validateToolInput(input: unknown, schema: JsonSchema | undefined): string | null {
  if (!isObj(input)) return "tool input must be a JSON object";
  if (!schema) return null;
  const clean = sanitizeJsonSchema(schema, { target: "anthropic" });
  const required = Array.isArray(clean.required) ? (clean.required as string[]) : [];
  for (const key of required) if (!(key in input)) return `missing required parameter "${key}"`;
  const props = isObj(clean.properties) ? clean.properties : {};
  for (const [key, value] of Object.entries(input)) {
    const ps = props[key];
    if (!isObj(ps)) continue;
    if ("type" in ps && value !== undefined && !typeOk(value, ps.type)) {
      return `parameter "${key}" should be of type ${JSON.stringify(ps.type)}`;
    }
    if (Array.isArray(ps.enum) && !ps.enum.some((e) => e === value)) {
      return `parameter "${key}" must be one of ${JSON.stringify(ps.enum)}`;
    }
  }
  return null;
}
