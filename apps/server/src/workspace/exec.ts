/**
 * Non-interactive command runner for agents + shell discovery (exec and interactive terminals).
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const isWin = process.platform === "win32";
export const EXEC_OUTPUT_CAP = 2 * 1024 * 1024;
export const EXEC_DEFAULT_TIMEOUT_MS = 120_000;

export interface ShellInfo {
  kind: "bash" | "powershell";
  path: string;
}

function whereAll(name: string): string[] {
  try {
    const r = spawnSync(isWin ? "where" : "which", isWin ? [name] : ["-a", name], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    if (r.status !== 0 || !r.stdout) return [];
    return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function exists(p: string | undefined): p is string {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

let gitBashCache: string | null | undefined;
/** Git Bash on Windows (never WSL's System32\bash.exe or the WindowsApps stub). */
export function findGitBash(): string | null {
  if (gitBashCache !== undefined) return gitBashCache;
  const candidates = [
    process.env.HIPIDE_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe") : undefined,
    process.env.ProgramW6432 ? path.join(process.env.ProgramW6432, "Git", "bin", "bash.exe") : undefined,
  ];
  // derive from git.exe location: <Git>\cmd\git.exe → <Git>\bin\bash.exe
  for (const g of whereAll("git")) {
    const root = path.resolve(path.dirname(g), "..");
    candidates.push(path.join(root, "bin", "bash.exe"));
  }
  for (const b of whereAll("bash")) {
    const lower = b.toLowerCase();
    if (lower.includes("\\windows\\system32\\") || lower.includes("\\windowsapps\\")) continue;
    candidates.push(b);
  }
  gitBashCache = candidates.find(exists) ?? null;
  return gitBashCache;
}

let pwshCache: string | null | undefined;
/** pwsh.exe (PowerShell 7) when installed, else Windows PowerShell. */
export function findPowerShell(): string {
  if (pwshCache === undefined) {
    const pwsh = whereAll("pwsh")[0] ?? (exists("C:\\Program Files\\PowerShell\\7\\pwsh.exe") ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : undefined);
    if (pwsh) pwshCache = pwsh;
    else {
      const sysRoot = process.env.SystemRoot ?? "C:\\Windows";
      const ps = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      pwshCache = exists(ps) ? ps : "powershell.exe";
    }
  }
  return pwshCache!;
}

let shellCache: ShellInfo | undefined;
/** The shell used by exec(): bash everywhere, Git Bash on Windows when present, else PowerShell. */
export function shellInfo(): ShellInfo {
  if (shellCache) return shellCache;
  if (isWin) {
    const bash = findGitBash();
    shellCache = bash ? { kind: "bash", path: bash } : { kind: "powershell", path: findPowerShell() };
  } else {
    const bash = exists("/bin/bash") ? "/bin/bash" : exists("/usr/bin/bash") ? "/usr/bin/bash" : whereAll("bash")[0];
    shellCache = bash ? { kind: "bash", path: bash } : { kind: "bash", path: "/bin/sh" };
  }
  return shellCache;
}

/** Default interactive shell for terminals. */
export function defaultTerminalShell(): { file: string; args: string[] } {
  if (isWin) return { file: findPowerShell(), args: ["-NoLogo"] };
  const sh = process.env.SHELL && exists(process.env.SHELL) ? process.env.SHELL : shellInfo().path;
  return { file: sh, args: [] };
}

/** Resolve a user-requested terminal shell name ("bash", "pwsh", "cmd", "powershell", path). */
export function resolveTerminalShell(name: string | undefined): { file: string; args: string[] } {
  if (!name) return defaultTerminalShell();
  const n = name.trim();
  const lower = n.toLowerCase().replace(/\.exe$/, "");
  if (isWin) {
    if (lower === "bash" || lower === "git-bash" || lower === "gitbash") {
      const b = findGitBash();
      if (b) return { file: b, args: ["--login", "-i"] };
    }
    if (lower === "pwsh" || lower === "powershell") return { file: findPowerShell(), args: ["-NoLogo"] };
    if (lower === "cmd") return { file: process.env.ComSpec ?? "cmd.exe", args: [] };
  }
  if (exists(n)) return { file: n, args: [] };
  const found = whereAll(n)[0];
  if (found) return { file: found, args: [] };
  return defaultTerminalShell();
}

/** Shells the user can pick for a new terminal, the default one first. */
export function terminalShells(): Array<{ id: string; label: string }> {
  if (!isWin) {
    const main = path.basename(defaultTerminalShell().file);
    return [...new Set([main, "bash", "zsh", "fish"])].filter((n) => n === main || whereAll(n)[0]).map((n) => ({ id: n, label: n }));
  }
  return [
    { id: "powershell", label: "PowerShell" },
    ...(findGitBash() ? [{ id: "bash", label: "Git Bash" }] : []),
    { id: "cmd", label: "Command Prompt" },
  ];
}

/** Kill a process and all its children. */
export function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWin) {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    } catch {
      /* already gone */
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
}

/** pids of running exec() children, killed when the server exits */
const running = new Set<number>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const pid of running) killTree(pid);
    running.clear();
  });
}

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
  env?: Record<string, string | undefined>;
}

export interface ExecResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

/** Run a shell command, collecting stdout+stderr (interleaved), with timeout / abort / output cap. */
export function runCommand(command: string, opts: ExecOptions): Promise<ExecResult> {
  const sh = shellInfo();
  const args = sh.kind === "bash" ? ["-lc", command] : ["-NoProfile", "-NonInteractive", "-Command", command];
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...opts.env,
    // keep Git Bash login shells in the requested cwd
    CHERE_INVOKING: "1",
    // non-interactive niceties
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: process.env.NO_COLOR ?? "1",
    TERM: "dumb",
  };
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : EXEC_DEFAULT_TIMEOUT_MS;

  return new Promise<ExecResult>((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ exitCode: null, output: "[aborted before start]", timedOut: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sh.path, args, {
        cwd: opts.cwd,
        env,
        windowsHide: true,
        detached: !isWin, // own process group so we can kill the whole tree
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e: any) {
      resolve({ exitCode: null, output: `Failed to start shell ${sh.path}: ${e?.message ?? e}`, timedOut: false });
      return;
    }

    const pid = child.pid;
    if (pid) {
      installExitHook();
      running.add(pid);
    }

    // keep head + tail when the output exceeds the cap
    const half = EXEC_OUTPUT_CAP / 2;
    let head = "";
    let tail = "";
    let dropped = 0;
    const push = (s: string) => {
      if (!s) return;
      try {
        opts.onData?.(s);
      } catch {
        /* listener errors must not break the run */
      }
      if (head.length < half) {
        const take = Math.min(s.length, half - head.length);
        head += s.slice(0, take);
        s = s.slice(take);
        if (!s) return;
      }
      tail += s;
      if (tail.length > half) {
        dropped += tail.length - half;
        tail = tail.slice(tail.length - half);
      }
    };
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    child.stdout!.on("data", (b: Buffer) => push(outDec.write(b)));
    child.stderr!.on("data", (b: Buffer) => push(errDec.write(b)));

    let timedOut = false;
    let aborted = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killTree(child.pid);
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code: number | null, extra?: string) => {
      if (settled) return;
      settled = true;
      if (pid) running.delete(pid);
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      push(outDec.end());
      push(errDec.end());
      let output = dropped > 0 ? `${head}\n\n…[${dropped} characters of output truncated]…\n\n${tail}` : head + tail;
      if (extra) output += (output && !output.endsWith("\n") ? "\n" : "") + extra;
      if (timedOut) output += `${output && !output.endsWith("\n") ? "\n" : ""}[command timed out after ${Math.round(timeoutMs / 1000)}s and was killed]`;
      else if (aborted) output += `${output && !output.endsWith("\n") ? "\n" : ""}[command aborted]`;
      resolve({ exitCode: timedOut || aborted ? null : code, output, timedOut });
    };
    child.on("error", (e) => finish(null, `Failed to run command: ${e.message}`));
    child.on("close", (code) => finish(code));
  });
}
