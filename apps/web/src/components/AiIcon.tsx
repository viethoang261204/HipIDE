/** Brand marks of AI vendors. Files come from @lobehub/icons-static-svg (MIT); they are bundled, trusted markup. */
import type { ProviderKind } from "@hipide/shared";
import claude from "@/assets/ai/claude-color.svg?raw";
import codex from "@/assets/ai/codex-color.svg?raw";
import deepseek from "@/assets/ai/deepseek-color.svg?raw";
import gemini from "@/assets/ai/gemini-color.svg?raw";
import grok from "@/assets/ai/grok.svg?raw";
import groq from "@/assets/ai/groq.svg?raw";
import kimi from "@/assets/ai/kimi-color.svg?raw";
import meta from "@/assets/ai/meta-color.svg?raw";
import mistral from "@/assets/ai/mistral-color.svg?raw";
import ollama from "@/assets/ai/ollama.svg?raw";
import openai from "@/assets/ai/openai.svg?raw";
import openrouter from "@/assets/ai/openrouter-color.svg?raw";
import qwen from "@/assets/ai/qwen-color.svg?raw";
import zhipu from "@/assets/ai/zhipu-color.svg?raw";
import { cn } from "@/components/ui";

const KIND_ICON: Record<ProviderKind, string> = {
  "anthropic-api": claude,
  "claude-code": claude,
  "openai-compat": openai,
  "codex-cli": openai,
  "gemini-api": gemini,
  "gemini-cli": gemini,
};

// first match wins; works on model ids and on base URLs
const NAME_ICON: Array<[RegExp, string]> = [
  [/openrouter/i, openrouter],
  [/claude|anthropic/i, claude],
  [/gemini|gemma|generativelanguage/i, gemini],
  [/codex/i, codex],
  [/deepseek/i, deepseek],
  [/groq/i, groq],
  [/grok|x\.ai/i, grok],
  [/qwen|qwq|dashscope/i, qwen],
  [/mistral|mixtral|codestral/i, mistral],
  [/kimi|moonshot/i, kimi],
  [/\bglm|zhipu|bigmodel|z\.ai/i, zhipu],
  [/ollama|:11434/i, ollama],
  [/llama/i, meta],
  [/gpt|openai|\bo[1-9]\b/i, openai],
];

const byName = (name: string | null | undefined) => (name ? NAME_ICON.find(([re]) => re.test(name))?.[1] : undefined);

function Mark({ svg, size, className }: { svg: string; size: number; className?: string }) {
  return <span aria-hidden className={cn("inline-flex shrink-0 leading-none", className)} style={{ fontSize: size }} dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Vendor of a model id; renders nothing for unknown models. */
export function ModelIcon({ model, size = 12, className }: { model: string; size?: number; className?: string }) {
  const svg = byName(model);
  return svg ? <Mark svg={svg} size={size} className={className} /> : null;
}

/** Avatar of a member that stands for an AI account: "ai:claude", "ai:gpt", "ai:<model id>". */
export function AiMark({ hint, size }: { hint: string; size: number }) {
  return <Mark svg={byName(hint) ?? openai} size={size} />;
}

/** Relays (openai-compat) are recognised by base URL, then by their default model. */
export function ProviderLogo({ kind, baseUrl, model, size = 32 }: { kind: ProviderKind; baseUrl?: string | null; model?: string | null; size?: number }) {
  const svg = (kind === "openai-compat" && (byName(baseUrl) ?? byName(model))) || KIND_ICON[kind] || openai;
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-md bg-hover text-fg" style={{ width: size, height: size }}>
      <Mark svg={svg} size={Math.round(size * 0.62)} />
    </span>
  );
}
