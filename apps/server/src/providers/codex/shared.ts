/**
 * Shared helpers for the "codex-cli" provider (ChatGPT plan via the official Codex CLI).
 *
 * Multi-account: account.options.configDir = CODEX_HOME ("" / "default" = the normal ~/.codex login).
 * New logins get <dataDir>/accounts/<id>/codex.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo } from "@hipide/shared";
import type { AccountWithSecret } from "../types.ts";
import { accountEnv, runCli } from "../util/cli.ts";

export const DEFAULT_CLI = "codex";

/** Used when `model/list` is unavailable (CLI too old / not logged in / offline). Verified against codex-cli 0.177. */
export const FALLBACK_MODELS: ModelInfo[] = [
  { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", supportsTools: true, supportsVision: true },
  { id: "gpt-6-luna", label: "GPT-6-Luna", supportsTools: true, supportsVision: true },
  { id: "gpt-5.6-luna", label: "GPT-5.6-Luna", supportsTools: true, supportsVision: true },
  { id: "default", label: "Default (Codex config)", supportsTools: true, supportsVision: true },
];

export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function accountOptions(account: Pick<AccountWithSecret, "options">): Record<string, string> {
  return account.options ?? {};
}

/** CLI binary for this account (options.binPath / cliPath / codexPath). */
export function cliBinOf(options?: Record<string, string>): string {
  const o = options ?? {};
  return (o.binPath || o.cliPath || o.codexPath || "").trim() || DEFAULT_CLI;
}

export function isDefaultConfigDir(configDir: string | undefined | null): boolean {
  const v = (configDir ?? "").trim();
  return !v || v.toLowerCase() === "default";
}

/** Resolve "~" and relative paths of a configured CODEX_HOME. null = default login (~/.codex or inherited CODEX_HOME). */
export function resolveConfigDir(configDir: string | undefined | null): string | null {
  if (isDefaultConfigDir(configDir)) return null;
  let v = (configDir as string).trim();
  if (v === "~" || v.startsWith("~/") || v.startsWith("~\\")) v = path.join(os.homedir(), v.slice(1));
  return path.resolve(v);
}

/** Where a new login's CODEX_HOME lives: <dataDir>/accounts/<id>/codex */
export function newAccountConfigDir(dataDir: string, id: string): string {
  return path.join(dataDir, "accounts", id, "codex");
}

/** Effective CODEX_HOME directory (for display / credential checks). */
export function effectiveCodexHome(options?: Record<string, string>): string {
  return resolveConfigDir(options?.configDir) ?? (process.env.CODEX_HOME?.trim() ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex"));
}

/**
 * Environment for any Codex process of this account.
 * - CODEX_HOME when the account has its own config dir
 * - API-key variables removed so the ChatGPT login is used (unless options.keepApiKeyEnv = "true")
 * - nested-session markers removed (the server may itself run inside a Codex sandbox)
 */
export function codexEnv(options: Record<string, string> | undefined, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const dir = resolveConfigDir(options?.configDir);
  const keepKeys = options?.keepApiKeyEnv === "true";
  const overrides: Record<string, string | undefined> = {
    CODEX_SANDBOX: undefined,
    CODEX_SANDBOX_NETWORK_DISABLED: undefined,
    CODEX_THREAD_ID: undefined,
    ...(keepKeys ? {} : { CODEX_API_KEY: undefined, OPENAI_API_KEY: undefined }),
    ...(dir ? { CODEX_HOME: dir } : {}),
    NO_COLOR: "1",
    ...extra,
  };
  const env = accountEnv(process.env, overrides);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
  return out;
}

/** Key identifying one app-server process (one per CODEX_HOME + binary). */
export function poolKeyOf(options?: Record<string, string>): string {
  return `${cliBinOf(options)}|${resolveConfigDir(options?.configDir) ?? "<default>"}|${options?.keepApiKeyEnv === "true" ? "k" : ""}`;
}

export interface CodexLoginStatus {
  loggedIn: boolean;
  method?: string;
  message: string;
}

/**
 * `codex login status` – exit 0 + "Logged in using ChatGPT" / "Logged in using an API key", exit 1 + "Not logged in".
 * Throws when the CLI is missing.
 */
export async function loginStatus(options: Record<string, string> | undefined, timeoutMs = 25_000): Promise<CodexLoginStatus> {
  const r = await runCli(cliBinOf(options), ["login", "status"], { env: codexEnv(options), timeoutMs });
  if (r.timedOut) throw new Error("`codex login status` timed out");
  const text = stripAnsi(`${r.stdout}\n${r.stderr}`).trim();
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => /logged in|not logged/i.test(l)) ?? text.split(/\r?\n/)[0] ?? "";
  const loggedIn = r.code === 0 && /logged in/i.test(line) && !/not logged in/i.test(line);
  const method = /chatgpt/i.test(line) ? "chatgpt" : /api key/i.test(line) ? "api-key" : /access token/i.test(line) ? "access-token" : undefined;
  if (r.code !== 0 && !/not logged/i.test(text) && !text) throw new Error(`codex login status failed (exit ${r.code})`);
  return { loggedIn, method, message: line || text.slice(0, 300) || `exit ${r.code}` };
}

/** Offline hint: does CODEX_HOME contain stored credentials? */
export function hasAuthFile(options?: Record<string, string>): boolean {
  return existsSync(path.join(effectiveCodexHome(options), "auth.json"));
}

/** Split "model@effort" (e.g. "gpt-6-luna@high"). */
export function parseModel(model: string | null | undefined, options?: Record<string, string>): { model: string | null; effort: string | null } {
  let m = (model ?? "").trim();
  let effort: string | null = null;
  const at = m.lastIndexOf("@");
  if (at > 0 && (REASONING_EFFORTS as readonly string[]).includes(m.slice(at + 1).toLowerCase())) {
    effort = m.slice(at + 1).toLowerCase();
    m = m.slice(0, at);
  }
  if (!effort && options?.reasoningEffort?.trim()) effort = options.reasoningEffort.trim().toLowerCase();
  return { model: m && m !== "default" ? m : null, effort };
}

export function stripAnsi(s: string): string {
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r(?!\n)/g, "\n");
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n\n… [${s.length - max} chars truncated] …\n\n${s.slice(-tail)}`;
}

export function safeJson(v: unknown, max = 2000): string {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return String(v);
  }
}

export function sanitizeServerName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_") || "mcp";
}
