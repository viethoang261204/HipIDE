/**
 * JSON-schema helpers shared by model providers (any provider MAY import these).
 *
 *   sanitizeJsonSchema(schema, { target })  → a cleaned deep copy that strict-ish tool APIs accept.
 *     target "openai"    – OpenAI-compatible relays (OpenAI, OpenRouter, Groq, DeepSeek, Ollama...):
 *                          inlines local $ref, drops $schema/$id/$comment/definitions, gives every
 *                          array an `items`, every object a `properties`, keeps `required` consistent.
 *     target "gemini"    – Google Gemini function declarations (OpenAPI 3 subset): additionally drops
 *                          additionalProperties/default/examples/patternProperties/const(→enum)/$ref,
 *                          collapses type arrays ["string","null"] → type + nullable, restricts `format`.
 *     target "anthropic" – light clean-up (inline $ref, drop meta keys), ensures type:object at the root.
 *
 *   sanitizeToolName(name) → a name matching ^[a-zA-Z0-9_-]{1,64}$ (OpenAI / Gemini constraint).
 */
import type { JsonSchema } from "../../tools/types.ts";

export type SchemaTarget = "openai" | "gemini" | "anthropic";

const META_KEYS = new Set(["$schema", "$id", "$comment", "definitions", "$defs"]);
const GEMINI_DROP = new Set([
  "additionalProperties",
  "default",
  "examples",
  "patternProperties",
  "unevaluatedProperties",
  "propertyNames",
  "dependentRequired",
  "dependentSchemas",
  "if",
  "then",
  "else",
  "not",
  "$ref",
  "contentEncoding",
  "contentMediaType",
  "readOnly",
  "writeOnly",
  "deprecated",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minContains",
  "maxContains",
  "uniqueItems",
]);
const GEMINI_FORMATS = new Set(["enum", "date-time"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function resolveRef(ref: string, root: Obj): Obj | null {
  if (!ref.startsWith("#/")) return null;
  let cur: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObj(cur)) return null;
    cur = cur[key];
  }
  return isObj(cur) ? cur : null;
}

function clean(node: unknown, root: Obj, target: SchemaTarget, depth: number, seenRefs: string[]): unknown {
  if (Array.isArray(node)) return node.map((n) => clean(n, root, target, depth + 1, seenRefs));
  if (!isObj(node)) return node;
  if (depth > 40) return {};

  // inline local refs (cycle-safe)
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    const target_ = seenRefs.includes(ref) ? null : resolveRef(ref, root);
    const rest: Obj = { ...node };
    delete rest.$ref;
    if (target_) return clean({ ...target_, ...rest }, root, target, depth + 1, [...seenRefs, ref]);
    // unresolved / recursive: degrade to an unconstrained value
    return clean({ ...rest, ...(Object.keys(rest).length ? {} : { type: "object" }) }, root, target, depth + 1, seenRefs);
  }

  const out: Obj = {};
  for (const [k, v] of Object.entries(node)) {
    if (META_KEYS.has(k)) continue;
    if (target === "gemini" && GEMINI_DROP.has(k)) continue;
    if (k === "properties" && isObj(v)) {
      const props: Obj = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = clean(pv, root, target, depth + 1, seenRefs);
      out.properties = props;
    } else if (k === "items" || k === "additionalProperties" || k === "contains") {
      out[k] = typeof v === "boolean" ? v : clean(v, root, target, depth + 1, seenRefs);
    } else if (k === "anyOf" || k === "oneOf" || k === "allOf" || k === "prefixItems") {
      out[k] = Array.isArray(v) ? v.map((s) => clean(s, root, target, depth + 1, seenRefs)) : v;
    } else {
      out[k] = v;
    }
  }

  // type normalisation
  if (target === "gemini") {
    if ("const" in out) {
      out.enum = [out.const];
      delete out.const;
    }
    if (Array.isArray(out.type)) {
      const types = (out.type as unknown[]).filter((t) => t !== "null");
      if (types.length !== (out.type as unknown[]).length) out.nullable = true;
      out.type = types[0] ?? "string";
    }
    if (typeof out.format === "string" && !GEMINI_FORMATS.has(out.format)) delete out.format;
    if (Array.isArray(out.enum)) {
      out.enum = (out.enum as unknown[]).filter((e) => e !== null).map((e) => String(e));
      if (!out.type) out.type = "string";
    }
    // Gemini does not support oneOf / allOf – map to anyOf / merge
    if (Array.isArray(out.oneOf)) {
      out.anyOf = out.oneOf;
      delete out.oneOf;
    }
    if (Array.isArray(out.allOf)) {
      const merged: Obj = {};
      for (const s of out.allOf as unknown[]) if (isObj(s)) Object.assign(merged, s);
      delete out.allOf;
      const own: Obj = { ...out };
      Object.assign(out, merged, own);
    }
    delete out.prefixItems;
    delete out.title;
  }

  const type = out.type;
  const isType = (t: string) => type === t || (Array.isArray(type) && type.includes(t));
  if (isType("array") && out.items === undefined) out.items = Array.isArray(out.prefixItems) && (out.prefixItems as unknown[]).length ? (out.prefixItems as unknown[])[0] : {};
  if (isType("array") && out.items === true) out.items = {};
  // Gemini rejects untyped array items
  if (target === "gemini" && isType("array") && isObj(out.items) && !out.items.type && !out.items.anyOf) out.items = { ...out.items, type: "string" };
  if (isType("object")) {
    if (!isObj(out.properties)) out.properties = {};
    if (Array.isArray(out.required)) {
      const props = out.properties as Obj;
      const req = (out.required as unknown[]).filter((r): r is string => typeof r === "string" && r in props);
      if (req.length) out.required = req;
      else delete out.required;
    }
    if (target === "gemini" && Object.keys(out.properties as Obj).length === 0) delete out.properties;
  }
  if (Array.isArray(out.enum) && (out.enum as unknown[]).length === 0) delete out.enum;
  return out;
}

/** Returns a cleaned deep copy of a tool input schema. Never throws. */
export function sanitizeJsonSchema(schema: JsonSchema | null | undefined, opts: { target?: SchemaTarget } = {}): JsonSchema {
  const target = opts.target ?? "openai";
  try {
    const root = isObj(schema) ? (JSON.parse(JSON.stringify(schema)) as Obj) : {};
    const out = clean(root, root, target, 0, []) as Obj;
    if (out.type !== "object") {
      if (out.type === undefined && !out.anyOf && !out.oneOf) out.type = "object";
      else return target === "gemini" ? { type: "object", properties: { value: out } } : { type: "object", properties: { value: out }, required: ["value"] };
    }
    if (!isObj(out.properties) && target !== "gemini") out.properties = {};
    return out;
  } catch {
    return { type: "object", properties: {} };
  }
}

/** Make a tool name acceptable for OpenAI/Gemini function calling (^[a-zA-Z0-9_-]{1,64}$). */
export function sanitizeToolName(name: string): string {
  let n = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!n) n = "tool";
  if (n.length > 64) {
    // keep it unique-ish: prefix + short hash
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (Math.imul(31, h) + name.charCodeAt(i)) | 0;
    n = n.slice(0, 55) + "_" + (h >>> 0).toString(36).slice(0, 8);
  }
  return n;
}
