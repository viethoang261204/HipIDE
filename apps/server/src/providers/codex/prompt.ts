/**
 * Turning HipIDE history into Codex input, and HipIDE MCP servers into Codex `mcp_servers` config.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderBlock, ProviderMessage, RunInput } from "../types.ts";
import { safeJson, sanitizeServerName } from "./shared.ts";

const MAX_HISTORY_CHARS = 120_000;

export interface PromptParts {
  text: string;
  /** absolute paths of temp image files (Codex `localImage` / `-i`) */
  images: string[];
  cleanup(): void;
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

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp" };

/**
 * Latest user turn (trailing user messages). When there is no Codex thread to resume, earlier history is
 * included as a compact transcript; `includeSystem` prepends the system prompt (exec fallback only – the
 * app-server path passes it as developerInstructions).
 */
export function buildPrompt(input: RunInput, resuming: boolean, includeSystem: boolean): PromptParts {
  const history: ProviderMessage[] = input.history;
  let start = history.length;
  while (start > 0 && history[start - 1].role === "user") start--;
  const trailing = history.slice(start);
  const earlier = history.slice(0, start);

  const sections: string[] = [];
  if (includeSystem && input.system?.trim()) sections.push(`<system_instructions>\n${input.system.trim()}\n</system_instructions>`);
  if (!resuming && earlier.length) {
    let transcript = earlier.map((m) => `### ${m.role === "user" ? "User" : "Assistant"}\n${blocksToText(m.content)}`).join("\n\n");
    if (transcript.length > MAX_HISTORY_CHARS) transcript = "…(earlier messages omitted)…\n" + transcript.slice(-MAX_HISTORY_CHARS);
    sections.push(`<conversation_history>\n${transcript}\n</conversation_history>\n\nContinue the conversation. The latest message follows.`);
  }

  const images: string[] = [];
  let dir: string | null = null;
  const texts: string[] = [];
  for (const m of trailing) {
    for (const b of m.content) {
      if (b.type === "text" && b.text.trim()) texts.push(b.text);
      else if (b.type === "tool_result") texts.push(`[tool result${b.isError ? " (error)" : ""}]\n${b.content}`);
      else if (b.type === "image") {
        try {
          if (!dir) {
            dir = path.join(os.tmpdir(), "hipide-codex", `${input.meta.runId}-${Date.now().toString(36)}`);
            mkdirSync(dir, { recursive: true });
          }
          const file = path.join(dir, `image-${images.length + 1}.${EXT[b.mime.toLowerCase()] ?? "png"}`);
          writeFileSync(file, Buffer.from(b.dataBase64, "base64"));
          images.push(file);
        } catch {
          texts.push("[image could not be attached]");
        }
      }
    }
  }
  if (texts.length) sections.push(texts.join("\n\n"));
  else sections.push(images.length ? "(see attached image)" : "Continue.");

  const tmp = dir;
  return {
    text: sections.join("\n\n"),
    images,
    cleanup: () => {
      if (!tmp) return;
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

/** Timeout for HipIDE host tools: delegate_task / message_agent may legitimately take a while. */
const HOST_TOOL_TIMEOUT_SEC = 3600;

/**
 * Codex `mcp_servers` table (config.toml shape, verified: `config: { mcp_servers: { hipide: { url } } }` in
 * thread/start|resume starts a streamable-HTTP MCP client named "hipide").
 */
export function mcpServersConfig(input: RunInput): Record<string, Record<string, unknown>> {
  const servers: Record<string, Record<string, unknown>> = {};
  for (const s of input.extraMcpServers ?? []) {
    const name = sanitizeServerName(s.name);
    const c = s.config as Record<string, any>;
    if (typeof c.command === "string" && c.command) {
      const entry: Record<string, unknown> = { command: c.command, args: Array.isArray(c.args) ? c.args.map(String) : [] };
      if (c.env && typeof c.env === "object") entry.env = Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, String(v)]));
      if (typeof c.cwd === "string" && c.cwd) entry.cwd = c.cwd;
      servers[name] = entry;
    } else if (typeof c.url === "string" && c.url) {
      const entry: Record<string, unknown> = { url: c.url };
      if (c.headers && typeof c.headers === "object") entry.http_headers = Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k, String(v)]));
      servers[name] = entry;
    }
  }
  if (input.hostMcp?.url) {
    servers[sanitizeServerName(input.hostMcp.name || "hipide")] = { url: input.hostMcp.url, tool_timeout_sec: HOST_TOOL_TIMEOUT_SEC, startup_timeout_sec: 30 };
  }
  return servers;
}

/** TOML literal for `-c key=value` overrides (exec fallback). */
export function tomlValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  if (v && typeof v === "object") {
    return `{ ${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlValue(x)}`)
      .join(", ")} }`;
  }
  return '""';
}
