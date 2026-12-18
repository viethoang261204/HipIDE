/**
 * Anthropic model catalogue, capability heuristics and price table.
 * Source: claude-api reference (models.md / model-migration.md), Dec 2026.
 */
import type { ModelInfo } from "@hipide/shared";

export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

/** Fallback list when /v1/models is unavailable (e.g. on a relay). Newest / recommended first. */
export const ANTHROPIC_MODELS: ModelInfo[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-opus-5", label: "Claude Opus 5", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindow: 1_000_000, supportsTools: true, supportsVision: true },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindow: 200_000, supportsTools: true, supportsVision: true },
];

/** Strip routing prefixes/suffixes relays sometimes add ("anthropic/claude-opus-5-5", dated snapshots). */
function norm(model: string): string {
  return model.toLowerCase().replace(/^.*\//, "").replace(/^anthropic\./, "");
}

/**
 * Models that accept `thinking: {type:"adaptive"}` + `output_config.effort`.
 * Older models (Opus/Sonnet 4.5 and earlier, Haiku 4.5) would need budget_tokens, which we never send,
 * so for them we simply omit thinking.
 */
export function supportsAdaptiveThinking(model: string): boolean {
  const m = norm(model);
  return (
    /^claude-(fable|mythos)-/.test(m) ||
    /^claude-(opus|sonnet|haiku)-([5-9])(\b|-)/.test(m) ||
    /^claude-(opus|sonnet)-4-([6-9])(\b|-|$)/.test(m)
  );
}

export function supportsEffort(model: string): boolean {
  const m = norm(model);
  return supportsAdaptiveThinking(model) || /^claude-opus-4-5(\b|-|$)/.test(m);
}

/** Server-side fallbacks: none for the Haiku line (docs: do not send `fallbacks` there). */
export function supportsFallbacks(model: string): boolean {
  const m = norm(model);
  return supportsAdaptiveThinking(model) && !/^claude-haiku-/.test(m);
}

interface Price {
  /** USD per million tokens */
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache write */
  cacheWrite: number;
}

const p = (input: number, output: number, cacheRead?: number, cacheWrite?: number): Price => ({
  input,
  output,
  cacheRead: cacheRead ?? input * 0.1,
  cacheWrite: cacheWrite ?? input * 1.25,
});

/** Ordered: first matching prefix wins (more specific first). */
const PRICES: Array<[RegExp, Price]> = [
  [/^claude-(fable|mythos)-5-2/, p(8, 40, 0.2, 10)],
  [/^claude-(fable|mythos)-5-1/, p(10, 50, 0.25)],
  [/^claude-(fable|mythos)-5/, p(10, 50, 1)],
  [/^claude-opus-5-5/, p(4, 20, 0.2, 5)],
  [/^claude-opus-5/, p(5, 25)],
  [/^claude-opus-4-[5-9]/, p(5, 25)],
  [/^claude-opus-4/, p(15, 75)],
  [/^claude-sonnet-5-5/, p(2, 10, 0.1)],
  [/^claude-sonnet-5/, p(2, 10)],
  [/^claude-sonnet-4/, p(3, 15)],
  [/^claude-haiku-4-5/, p(1, 5)],
];

/** Cost in USD for one response; null when the model is unknown (e.g. relay-specific names). */
export function computeCostUsd(
  model: string,
  u: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number | undefined {
  const m = norm(model);
  let price: Price | undefined;
  if (/^claude-haiku-5/.test(m)) {
    // tiered on prompt size: ≤100K tokens vs above
    const prompt = u.input + u.cacheRead + u.cacheWrite;
    price = prompt <= 100_000 ? p(0.1, 0.5) : p(0.5, 2.5);
  } else {
    price = PRICES.find(([re]) => re.test(m))?.[1];
  }
  if (!price) return undefined;
  const usd =
    (u.input * price.input + u.output * price.output + u.cacheRead * price.cacheRead + u.cacheWrite * price.cacheWrite) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
