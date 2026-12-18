/**
 * Shared helpers for the "gemini-cli" provider (Google account login of the official Gemini CLI).
 *
 * Verified against @google/gemini-cli 0.74.x (bundle source):
 *  - GEMINI_CLI_HOME replaces the home directory: config lives in $GEMINI_CLI_HOME/.gemini/
 *    (settings.json, oauth_creds.json, google_accounts.json, tmp/<project>/chats/...).
 *  - OAuth credentials are written to <home>/.gemini/oauth_creds.json unless
 *    GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true (then the OS keychain is used – we unset it for isolation).
 *  - GOOGLE_GENAI_USE_GCA=true selects "Login with Google" (oauth-personal) when settings have no auth type.
 *  - GEMINI_CLI_TRUST_WORKSPACE=true skips the folder-trust check in headless mode.
 *  - GEMINI_CLI_SYSTEM_SETTINGS_PATH points at the highest-precedence settings file (used for per-run MCP / hooks).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelInfo } from "@hipide/shared";
import { accountEnv, runCli, which } from "../util/cli.ts";

export const GEMINI_NPM_PACKAGE = "@google/gemini-cli";

export interface GeminiBin {
  bin: string;
  /** args placed before the CLI's own args (npx -y @google/gemini-cli ...) */
  prefix: string[];
  via: "custom" | "path" | "npx";
}

/** options.binPath → `gemini` on PATH → `npx -y @google/gemini-cli`. */
export function resolveGeminiBin(options?: Record<string, string>): GeminiBin {
  const custom = (options?.binPath || options?.cliPath || options?.geminiPath || "").trim();
  if (custom) return { bin: custom, prefix: [], via: "custom" };
  if (which("gemini")) return { bin: "gemini", prefix: [], via: "path" };
  if (which("npx")) return { bin: "npx", prefix: ["-y", GEMINI_NPM_PACKAGE], via: "npx" };
  const e = new Error('Không tìm thấy Gemini CLI: cài `npm i -g @google/gemini-cli` hoặc đặt "binPath" trong account options.');
  (e as any).code = "ENOENT";
  throw e;
}

export function isDefaultHome(configDir: string | undefined | null): boolean {
  const v = (configDir ?? "").trim();
  return !v || v.toLowerCase() === "default";
}

/** GEMINI_CLI_HOME for the account, or null for the user's normal ~/.gemini login. */
export function resolveGeminiHome(configDir: string | undefined | null): string | null {
  if (isDefaultHome(configDir)) return null;
  let v = (configDir as string).trim();
  if (v === "~" || v.startsWith("~/") || v.startsWith("~\\")) v = path.join(os.homedir(), v.slice(1));
  return path.resolve(v);
}

/** <dataDir>/accounts/<id>/gemini */
export function newAccountGeminiHome(dataDir: string, id: string): string {
  return path.join(dataDir, "accounts", id, "gemini");
}

/** The .gemini directory the CLI uses for this account. */
export function geminiDotDir(configDir: string | undefined | null): string {
  return path.join(resolveGeminiHome(configDir) ?? os.homedir(), ".gemini");
}

/**
 * Environment for any Gemini CLI process of this account.
 * Isolated accounts (own configDir) are forced onto their Google login: API-key / Vertex / gateway
 * variables from the server's environment are removed so they cannot leak into the account.
 */
export function geminiEnv(options: Record<string, string> | undefined, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const home = resolveGeminiHome(options?.configDir);
  const overrides: Record<string, string | undefined> = {
    GEMINI_CLI_TRUST_WORKSPACE: "true",
    // never let a parent Gemini CLI / IDE session leak in
    GEMINI_CLI_IDE_PID: undefined,
    GEMINI_CLI_IDE_SERVER_PORT: undefined,
    GEMINI_CLI_IDE_WORKSPACE_PATH: undefined,
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  if (home) {
    Object.assign(overrides, {
      GEMINI_CLI_HOME: home,
      GOOGLE_GENAI_USE_GCA: "true",
      GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      GOOGLE_GENAI_USE_VERTEXAI: undefined,
      GOOGLE_GEMINI_BASE_URL: undefined,
      GOOGLE_VERTEX_BASE_URL: undefined,
      GOOGLE_CLOUD_ACCESS_TOKEN: undefined,
      GEMINI_CLI_USE_COMPUTE_ADC: undefined,
    });
  }
  return accountEnv(process.env, { ...overrides, ...extra });
}

function readJson(file: string): any | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Stored OAuth credentials of the account (file storage only), or null. Never logged. */
export function hasOauthCreds(configDir: string | undefined | null): boolean {
  const j = readJson(path.join(geminiDotDir(configDir), "oauth_creds.json"));
  return !!j && typeof j === "object" && (typeof j.refresh_token === "string" || typeof j.access_token === "string");
}

export function cachedEmail(configDir: string | undefined | null): string | undefined {
  const j = readJson(path.join(geminiDotDir(configDir), "google_accounts.json"));
  return j && typeof j.active === "string" && j.active ? j.active : undefined;
}

export function selectedAuthType(configDir: string | undefined | null): string | undefined {
  const j = readJson(path.join(geminiDotDir(configDir), "settings.json"));
  const t = j?.security?.auth?.selectedType ?? j?.selectedAuthType;
  return typeof t === "string" ? t : undefined;
}

/** Make the account's user settings select "Login with Google" (keeps every other setting). */
export function ensureOauthSelected(home: string): void {
  const dot = path.join(home, ".gemini");
  mkdirSync(dot, { recursive: true });
  const file = path.join(dot, "settings.json");
  const cur = readJson(file) ?? {};
  cur.security = cur.security && typeof cur.security === "object" ? cur.security : {};
  cur.security.auth = cur.security.auth && typeof cur.security.auth === "object" ? cur.security.auth : {};
  if (cur.security.auth.selectedType === "oauth-personal") return;
  cur.security.auth.selectedType = "oauth-personal";
  writeFileSync(file, JSON.stringify(cur, null, 2), "utf8");
}

/** Platform default of the system settings file (we merge it into our per-run override so admin settings survive). */
export function defaultSystemSettingsPath(): string {
  if (process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (process.platform === "win32") return path.join(process.env.ProgramData ?? "C:\\ProgramData", "gemini-cli", "settings.json");
  if (process.platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  return "/etc/gemini-cli/settings.json";
}

export function readSystemSettings(): Record<string, any> {
  const p = defaultSystemSettingsPath();
  return existsSync(p) ? (readJson(p) ?? {}) : {};
}

export const GEMINI_CLI_FALLBACK_MODELS: ModelInfo[] = [
  { id: "auto", label: "Auto (Gemini CLI chooses)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (preview)", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
  { id: "gemini-3.1-flash-lite", label: "Gemini 3.1 Flash-Lite", contextWindow: 1_048_576, supportsTools: true, supportsVision: true },
];

/** `gemini --list-models -o json` (works without a login). */
export async function listCliModels(options: Record<string, string> | undefined): Promise<ModelInfo[]> {
  const b = resolveGeminiBin(options);
  const r = await runCli(b.bin, [...b.prefix, "--list-models", "-o", "json"], { env: geminiEnv(options), timeoutMs: 120_000, cwd: os.tmpdir() });
  const text = r.stdout;
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 300));
  const arr = JSON.parse(text.slice(start, end + 1)) as Array<Record<string, any>>;
  const out: ModelInfo[] = [];
  for (const m of arr) {
    const id = String(m.id ?? m.modelId ?? m.name ?? "").trim();
    if (!id) continue;
    out.push({
      id,
      label: id === "auto" ? "Auto (Gemini CLI chooses)" : String(m.displayName || m.name || id),
      contextWindow: typeof m.contextLimits?.inputTokens === "number" ? m.contextLimits.inputTokens : undefined,
      supportsTools: true,
      supportsVision: true,
    });
  }
  return out;
}

/** Strip ANSI / OSC escape sequences from terminal output. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r(?!\n)/g, "\n");
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  return `${s.slice(0, head)}\n… [${s.length - max} chars truncated] …\n${s.slice(-(max - head))}`;
}
