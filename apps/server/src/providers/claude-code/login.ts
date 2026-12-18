/**
 * Interactive Claude Code login for a fresh CLAUDE_CONFIG_DIR.
 *
 * Runs `claude auth login --claudeai [--email <e>]` inside a pseudo-terminal (falls back to plain pipes when
 * node-pty is unavailable). The CLI prints an OAuth URL (`https://claude.ai/oauth/authorize?...`), tries to open
 * the browser itself and waits on a local callback; when the callback can't be reached it shows
 * "Paste code here if prompted >" – submitLoginCode() types the code into the terminal.
 * Success = CLI exits 0 and `claude auth status --json` reports loggedIn.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";
import type { ID, LoginFlow } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import { killTree, resolveSpawn, spawnCli } from "../util/cli.ts";
import { authStatus, claudeEnv, cliBinOf, newAccountConfigDir, resolveConfigDir, stripAnsi } from "./shared.ts";

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const isWin = process.platform === "win32";

/** LoginFlow plus the fields the account registry needs to create the account on success. */
export type ClaudeLoginFlow = LoginFlow & { options?: Record<string, string>; email?: string; label?: string };

interface Terminal {
  write(data: string): void;
  kill(): void;
  onData(fn: (d: string) => void): void;
  onExit(fn: (code: number | null) => void): void;
}

type PtyModule = typeof import("@lydell/node-pty");
let ptyModule: PtyModule | null | undefined;
function loadPty(): PtyModule | null {
  if (ptyModule !== undefined) return ptyModule;
  try {
    const req = createRequire(import.meta.url);
    ptyModule = req("@lydell/node-pty") as PtyModule;
  } catch {
    ptyModule = null;
  }
  return ptyModule;
}

function spawnTerminal(bin: string, args: string[], env: Record<string, string>, cwd: string): Terminal {
  const pty = loadPty();
  if (pty) {
    try {
      const r = resolveSpawn(bin, args);
      // node-pty on Windows takes a raw command line string; keep cmd.exe verbatim args intact.
      const p = pty.spawn(r.command, isWin && r.windowsVerbatimArguments ? r.args.join(" ") : r.args, {
        name: "xterm-256color",
        cols: 400,
        rows: 50,
        cwd,
        env,
      });
      return {
        write: (d) => p.write(d),
        kill: () => {
          try {
            p.kill();
          } catch {
            /* already gone */
          }
        },
        onData: (fn) => void p.onData(fn),
        onExit: (fn) => void p.onExit((e) => fn(e.exitCode)),
      };
    } catch (e) {
      if ((e as any)?.code === "ENOENT") throw e;
      // fall through to pipes
    }
  }
  const child: ChildProcess = spawnCli(bin, args, { env, cwd });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  return {
    write: (d) => child.stdin?.write(d),
    kill: () => killTree(child),
    onData: (fn) => {
      child.stdout?.on("data", fn);
      child.stderr?.on("data", fn);
    },
    onExit: (fn) => {
      child.on("close", (code) => fn(code));
      child.on("error", () => fn(-1));
    },
  };
}

interface LoginState {
  flow: ClaudeLoginFlow;
  term: Terminal;
  output: string;
  timer: NodeJS.Timeout;
  onUpdate: (f: LoginFlow) => void;
  finished: boolean;
}

const URL_RE = /https:\/\/[^\s\u0007\u001b"'<>]+/g;

export function createClaudeLoginManager(ctx: AppContext) {
  const flows = new Map<ID, LoginState>();

  function emit(st: LoginState) {
    try {
      st.onUpdate({ ...st.flow });
    } catch (e) {
      ctx.log.warn("[claude-code] login onUpdate failed", e);
    }
  }

  function finish(st: LoginState, patch: Partial<ClaudeLoginFlow>) {
    if (st.finished) return;
    st.finished = true;
    clearTimeout(st.timer);
    st.term.kill();
    Object.assign(st.flow, patch);
    emit(st);
    // keep the final state around a little for status polling
    setTimeout(() => flows.delete(st.flow.loginId), 15 * 60 * 1000).unref?.();
  }

  async function start(opts: { label?: string; options?: Record<string, string> }, onUpdate: (f: LoginFlow) => void): Promise<LoginFlow> {
    const loginId = randomUUID();
    const options: Record<string, string> = { ...(opts.options ?? {}) };
    const configDir = resolveConfigDir(options.configDir) ?? newAccountConfigDir(ctx.config.dataDir, loginId);
    options.configDir = configDir;
    mkdirSync(configDir, { recursive: true });

    const args = ["auth", "login", options.console === "true" ? "--console" : "--claudeai"];
    if (options.email) args.push("--email", options.email);
    if (options.sso === "true") args.push("--sso");

    const flow: ClaudeLoginFlow = {
      loginId,
      kind: "claude-code",
      status: "pending",
      instructions: "Đang khởi động Claude Code login… (starting `claude auth login`)",
      options: { ...options, configDir },
      label: opts.label,
    };

    let term: Terminal;
    try {
      // the login process must not inherit the server's CLAUDE_CONFIG_DIR / API keys
      term = spawnTerminal(cliBinOf(options), args, claudeEnv(options, { CLAUDE_CONFIG_DIR: configDir }), configDir);
    } catch (e) {
      flow.status = "error";
      flow.message = (e as Error).message;
      flow.instructions = "Không chạy được Claude Code CLI. Cài bằng `npm i -g @anthropic-ai/claude-code` rồi thử lại.";
      onUpdate({ ...flow });
      return { ...flow };
    }

    const st: LoginState = {
      flow,
      term,
      output: "",
      onUpdate,
      finished: false,
      timer: setTimeout(() => {
        finish(st, { status: "error", message: "Hết thời gian đăng nhập (10 phút). Login timed out." });
      }, LOGIN_TIMEOUT_MS),
    };
    st.timer.unref?.();
    flows.set(loginId, st);

    term.onData((chunk) => {
      if (st.finished) return;
      st.output = (st.output + chunk).slice(-64 * 1024);
      let changed = false;
      if (!st.flow.url) {
        const urls = st.output.match(URL_RE) ?? [];
        const url = urls.find((u) => /oauth|authorize/i.test(u)) ?? urls[0];
        if (url) {
          st.flow.url = url.replace(/[).,;]+$/, "");
          st.flow.instructions =
            "Mở link để đăng nhập tài khoản Claude (Pro/Max). Trình duyệt có thể đã tự mở. Nếu trang hiển thị mã code, dán mã đó vào đây. — Open the link and sign in; paste the code if one is shown.";
          changed = true;
        }
      }
      const plain = stripAnsi(st.output);
      if (/paste code/i.test(plain) && !/dán mã/i.test(st.flow.message ?? "")) {
        st.flow.message = "Đang chờ đăng nhập… nếu trang web hiển thị mã, dán mã vào ô bên dưới (paste code).";
        changed = true;
      }
      if (/invalid code|error/i.test(lastLines(plain, 3)) && st.flow.url) {
        const msg = lastLines(plain, 3).trim();
        if (msg && msg !== st.flow.message) {
          st.flow.message = msg.slice(0, 300);
          changed = true;
        }
      }
      if (changed) emit(st);
    });

    term.onExit((code) => {
      if (st.finished) return;
      void (async () => {
        try {
          const status = await authStatus(st.flow.options);
          if (status.loggedIn) {
            finish(st, {
              status: "success",
              email: status.email,
              message: status.email ? `Đã đăng nhập: ${status.email}${status.subscriptionType ? ` (${status.subscriptionType})` : ""}` : "Đã đăng nhập Claude Code.",
              instructions: "Đăng nhập thành công. Logged in.",
            });
            return;
          }
        } catch (e) {
          ctx.log.warn("[claude-code] auth status after login failed", (e as Error).message);
        }
        const tail = lastLines(stripAnsi(st.output), 6).trim();
        finish(st, {
          status: "error",
          message: `Đăng nhập thất bại (exit ${code ?? "?"})${tail ? `: ${tail.slice(0, 500)}` : ""}`,
        });
      })();
    });

    emit(st);
    return { ...flow };
  }

  async function submitCode(loginId: ID, code: string): Promise<LoginFlow> {
    const st = flows.get(loginId);
    if (!st) throw new Error("Phiên đăng nhập không tồn tại hoặc đã hết hạn (login flow not found).");
    if (st.finished) return { ...st.flow };
    const clean = code.trim();
    if (!clean) throw new Error("Mã code trống.");
    st.term.write(clean);
    // a separate Enter makes TUIs treat the code as pasted text followed by submit
    setTimeout(() => st.term.write("\r"), 150);
    st.flow.message = "Đã gửi mã, đang xác minh… (code submitted, verifying)";
    emit(st);
    return { ...st.flow };
  }

  function get(loginId: ID): LoginFlow | undefined {
    const st = flows.get(loginId);
    return st ? { ...st.flow } : undefined;
  }

  function cancelAll() {
    for (const st of flows.values()) finish(st, { status: "error", message: "cancelled" });
  }

  return { start, submitCode, get, cancelAll };
}

function lastLines(s: string, n: number): string {
  return s
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-n)
    .join("\n");
}
