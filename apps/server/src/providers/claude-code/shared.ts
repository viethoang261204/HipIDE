/**
 * Shared helpers for the "claude-code" provider (Claude Pro/Max subscription via the logged-in Claude Code CLI).
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountWithSecret } from "../types.ts";
import { accountEnv, runCli } from "../util/cli.ts";

export const DEFAULT_CLI = "claude";

/** Option keys accepted for the CLI binary path (account.options). */
export function cliBinOf(options?: Record<string, string>): string {
  const o = options ?? {};
  return (o.binPath || o.cliPath || o.claudePath || "").trim() || DEFAULT_CLI;
}

/** True when the account uses the user's normal ~/.claude login. */
export function isDefaultConfigDir(configDir: string | undefined | null): boolean {
  const v = (configDir ?? "").trim();
  return !v || v.toLowerCase() === "default";
}

/** Resolve "~" and relative paths of a configured config dir. Returns null for the default login. */
export function resolveConfigDir(configDir: string | undefined | null): string | null {
  if (isDefaultConfigDir(configDir)) return null;
  let v = (configDir as string).trim();
  if (v === "~" || v.startsWith("~/") || v.startsWith("~\\")) v = path.join(os.homedir(), v.slice(1));
  return path.resolve(v);
}

/** Where a new login's CLAUDE_CONFIG_DIR lives: <dataDir>/accounts/<id>/claude */
export function newAccountConfigDir(dataDir: string, id: string): string {
  return path.join(dataDir, "accounts", id, "claude");
}

/**
 * Environment for any Claude Code process of this account.
 * - CLAUDE_CONFIG_DIR when the account has its own config dir
 * - API-key variables removed so the subscription (OAuth) login is used, unless options.keepApiKeyEnv = "true"
 * - nested-session markers removed (the server may itself be started from inside Claude Code)
 */
export function claudeEnv(options: Record<string, string> | undefined, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const dir = resolveConfigDir(options?.configDir);
  const keepKeys = options?.keepApiKeyEnv === "true";
  const overrides: Record<string, string | undefined> = {
    CLAUDECODE: undefined,
    CLAUDE_CODE_ENTRYPOINT: undefined,
    CLAUDE_CODE_SSE_PORT: undefined,
    ...(keepKeys ? {} : { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined }),
    ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}),
    ...extra,
  };
  const env = accountEnv(process.env, overrides);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
  return out;
}

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
  configDirectory?: string;
  loginExpiresAt?: string | null;
}

function parseJsonLoose(text: string): any | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * `claude auth status --json` for the account's config dir.
 * Exits 0 when logged in, 1 when not – both print JSON on stdout.
 * Throws when the CLI is missing or produced no parseable output.
 */
export async function authStatus(options: Record<string, string> | undefined, timeoutMs = 25_000): Promise<ClaudeAuthStatus> {
  const r = await runCli(cliBinOf(options), ["auth", "status", "--json"], { env: claudeEnv(options), timeoutMs });
  if (r.timedOut) throw new Error("`claude auth status` timed out");
  const j = parseJsonLoose(r.stdout) ?? parseJsonLoose(r.stderr);
  if (!j || typeof j.loggedIn !== "boolean") {
    throw new Error(`Không đọc được trạng thái đăng nhập Claude Code: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 400)}`);
  }
  return {
    loggedIn: j.loggedIn,
    authMethod: j.authMethod,
    email: typeof j.email === "string" ? j.email : undefined,
    orgName: j.orgName,
    subscriptionType: j.subscriptionType ?? j.planTier,
    configDirectory: j.configDirectory,
    loginExpiresAt: j.loginExpiresAt ?? null,
  };
}

/** Cheap offline hint: does the config dir contain stored credentials? (macOS uses the keychain, so this is only a hint.) */
export function hasCredentialFile(options: Record<string, string> | undefined): boolean {
  const dir = resolveConfigDir(options?.configDir) ?? path.join(os.homedir(), ".claude");
  return existsSync(path.join(dir, ".credentials.json"));
}

export function accountOptions(account: AccountWithSecret): Record<string, string> {
  return account.options ?? {};
}

/** Strip ANSI / OSC escape sequences from terminal output. */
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
