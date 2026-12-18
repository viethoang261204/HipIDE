/**
 * CLI helpers for "account" providers that wrap official CLIs (claude, codex, gemini). Any provider MAY import these.
 *
 *   which(bin, extraDirs?)            – absolute path of an executable on PATH (+ npm global / common dirs), or null.
 *                                       Honours PATHEXT on Windows (claude.cmd, codex.exe ...).
 *   resolveSpawn(bin, args)           – {command, args, shell, windowsVerbatimArguments} safe for child_process.spawn,
 *                                       handling Windows .cmd/.bat shims (Node ≥ 20 refuses to spawn them without a shell).
 *   runCli(bin, args, opts)           – spawn + collect stdout/stderr with timeout, AbortSignal, env, cwd, stdin input.
 *   spawnCli(bin, args, opts)         – spawn with the same resolution, returns the ChildProcess (for streaming use).
 *   accountEnv(base?, overrides?)     – copy of process.env merged with overrides, dropping undefined values.
 *   defaultConfigRoot(kind, id)       – ~/.hipide/accounts/<kind>/<id> style directory for per-account CLI config.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const isWin = process.platform === "win32";

function commonBinDirs(): string[] {
  const home = os.homedir();
  const dirs: string[] = [];
  if (isWin) {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    dirs.push(path.join(appData, "npm"), path.join(local, "pnpm"), path.join(home, ".bun", "bin"), path.join(home, ".local", "bin"), path.join(home, ".claude", "local"));
    if (process.env.PNPM_HOME) dirs.push(process.env.PNPM_HOME);
  } else {
    dirs.push(
      path.join(home, ".local", "bin"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".claude", "local"),
      path.join(home, ".volta", "bin"),
      "/usr/local/bin",
      "/opt/homebrew/bin",
    );
    if (process.env.PNPM_HOME) dirs.push(process.env.PNPM_HOME);
  }
  return dirs;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Find an executable. Absolute / relative paths are returned as-is when they exist. */
export function which(bin: string, extraDirs: string[] = []): string | null {
  if (!bin) return null;
  const exts = isWin ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map((e) => e.toLowerCase()) : [""];
  const candidatesFor = (base: string) => (isWin ? (path.extname(base) ? [base, ...exts.map((e) => base + e)] : exts.map((e) => base + e)) : [base]);

  if (bin.includes("/") || bin.includes("\\")) {
    for (const c of candidatesFor(path.resolve(bin))) if (isFile(c)) return c;
    return null;
  }
  const dirs = [...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter), ...extraDirs, ...commonBinDirs()].filter(Boolean);
  const seen = new Set<string>();
  for (const dir of dirs) {
    const d = dir.replace(/^"|"$/g, "");
    if (seen.has(d)) continue;
    seen.add(d);
    for (const c of candidatesFor(path.join(d, bin))) if (isFile(c)) return c;
  }
  return null;
}

function quoteWinArg(a: string): string {
  if (a === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(a)) return a;
  return '"' + a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")+ '"';
}

export interface ResolvedSpawn {
  command: string;
  args: string[];
  shell: boolean;
  windowsVerbatimArguments?: boolean;
}

/** Make (bin, args) spawnable on every platform. Throws a helpful error when the binary is not found. */
export function resolveSpawn(bin: string, args: string[]): ResolvedSpawn {
  const full = which(bin) ?? (existsSync(bin) ? bin : null);
  if (!full) {
    const e = new Error(`Không tìm thấy lệnh "${bin}" (not found on PATH). Cài đặt CLI hoặc đặt đường dẫn trong account options (binPath).`);
    (e as any).code = "ENOENT";
    throw e;
  }
  if (isWin && /\.(cmd|bat)$/i.test(full)) {
    const line = [quoteWinArg(full), ...args.map(quoteWinArg)].join(" ");
    return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], shell: false, windowsVerbatimArguments: true };
  }
  return { command: full, args, shell: false };
}

export function accountEnv(base: NodeJS.ProcessEnv = process.env, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export interface SpawnCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  stdio?: SpawnOptions["stdio"];
}

export function spawnCli(bin: string, args: string[], opts: SpawnCliOptions = {}): ChildProcess {
  const r = resolveSpawn(bin, args);
  const child = spawn(r.command, r.args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    shell: r.shell,
    windowsHide: true,
    windowsVerbatimArguments: r.windowsVerbatimArguments,
    stdio: opts.stdio ?? ["pipe", "pipe", "pipe"],
  });
  if (opts.signal) {
    const kill = () => killTree(child);
    if (opts.signal.aborted) kill();
    else {
      opts.signal.addEventListener("abort", kill, { once: true });
      child.once("exit", () => opts.signal?.removeEventListener("abort", kill));
    }
  }
  return child;
}

/** Kill a child and (on Windows) its whole process tree. */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  try {
    if (isWin && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    else child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

export interface RunCliOptions extends SpawnCliOptions {
  timeoutMs?: number;
  input?: string;
  /** cap collected output (default 4 MB each) */
  maxBytes?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface RunCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runCli(bin: string, args: string[], opts: RunCliOptions = {}): Promise<RunCliResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnCli(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      reject(e);
      return;
    }
    const max = opts.maxBytes ?? 4 * 1024 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, opts.timeoutMs)
      : null;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < max) stdout += d;
      opts.onStdout?.(d);
    });
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < max) stderr += d;
      opts.onStderr?.(d);
    });
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/** Per-account config directory root for CLI providers: <home>/.hipide/accounts/<kind>/<id>. */
export function defaultConfigRoot(kind: string, id: string, dataDir?: string): string {
  return path.join(dataDir ?? path.join(os.homedir(), ".hipide"), "accounts", kind, id);
}
