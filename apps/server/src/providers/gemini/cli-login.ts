/**
 * Google login for the Gemini CLI provider (fresh GEMINI_CLI_HOME per account).
 *
 * Mode "code" (default when @lydell/node-pty loads): runs the interactive CLI inside a pseudo-terminal with
 * NO_BROWSER=true and security.auth.selectedType="oauth-personal". The CLI then prints
 * "Please visit the following URL to authorize the application: <url>" and asks "Enter the authorization code:".
 * The URL is reported in the LoginFlow; submitLoginCode() types the code into the terminal.
 *
 * Mode "browser" (options.loginMode = "browser", or no PTY available): runs the CLI headless; it asks for consent
 * on stdin ("y") and opens the system browser on a localhost OAuth callback. The URL is NOT printed by the CLI in
 * headless mode, so the browser must open on this machine.
 *
 * Success = <home>/.gemini/oauth_creds.json appears (written by the CLI) → flow { status: "success", options: { configDir }, email }.
 */
import { randomUUID } from "node:crypto";
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import type { ID, LoginFlow } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import { killTree, resolveSpawn, spawnCli } from "../util/cli.ts";
import { errorMessage } from "../util/retry.ts";
import { cachedEmail, ensureOauthSelected, geminiEnv, hasOauthCreds, newAccountGeminiHome, resolveGeminiBin, resolveGeminiHome, stripAnsi } from "./cli-shared.ts";

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const isWin = process.platform === "win32";

export type GeminiLoginFlow = LoginFlow & { options?: Record<string, string>; email?: string; label?: string };

interface Terminal {
  write(data: string): void;
  kill(): void;
  onData(fn: (d: string) => void): void;
  onExit(fn: (code: number | null) => void): void;
  pty: boolean;
}

type PtyModule = typeof import("@lydell/node-pty");
let ptyModule: PtyModule | null | undefined;
function loadPty(): PtyModule | null {
  if (ptyModule !== undefined) return ptyModule;
  try {
    ptyModule = createRequire(import.meta.url)("@lydell/node-pty") as PtyModule;
  } catch {
    ptyModule = null;
  }
  return ptyModule;
}

function killPid(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (isWin) spawnChild("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
    else process.kill(pid, "SIGTERM");
  } catch {
    /* gone */
  }
}

function spawnPty(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Terminal | null {
  const pty = loadPty();
  if (!pty) return null;
  try {
    const r = resolveSpawn(bin, args);
    const p = pty.spawn(r.command, isWin && r.windowsVerbatimArguments ? r.args.join(" ") : r.args, {
      name: "xterm-256color",
      cols: 2000, // the OAuth URL is ~600 chars: keep it on one line
      rows: 50,
      cwd,
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => typeof v === "string")) as Record<string, string>,
    });
    return {
      pty: true,
      write: (d) => p.write(d),
      kill: () => {
        killPid(p.pid);
        try {
          p.kill();
        } catch {
          /* gone */
        }
      },
      onData: (fn) => void p.onData(fn),
      onExit: (fn) => void p.onExit((e) => fn(e.exitCode)),
    };
  } catch (e) {
    if ((e as any)?.code === "ENOENT") throw e;
    return null;
  }
}

function spawnPipes(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Terminal {
  const child: ChildProcess = spawnCli(bin, args, { env, cwd });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdin?.on("error", () => undefined);
  return {
    pty: false,
    write: (d) => child.stdin?.write(d),
    kill: () => killTree(child),
    onData: (fn) => {
      child.stdout?.on("data", fn);
      child.stderr?.on("data", fn);
    },
    onExit: (fn) => {
      child.on("close", (c) => fn(c));
      child.on("error", () => fn(-1));
    },
  };
}

interface LoginState {
  flow: GeminiLoginFlow;
  term: Terminal | null;
  home: string;
  output: string;
  onUpdate: (f: LoginFlow) => void;
  timers: NodeJS.Timeout[];
  done: boolean;
}

const URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/g;

export function createGeminiLogin(ctx: AppContext) {
  const flows = new Map<ID, LoginState>();

  const update = (s: LoginState, patch: Partial<GeminiLoginFlow>) => {
    s.flow = { ...s.flow, ...patch };
    try {
      s.onUpdate(s.flow);
    } catch (e) {
      ctx.log.warn(`[gemini-cli] login onUpdate failed: ${errorMessage(e)}`);
    }
  };

  const finish = (s: LoginState, patch: Partial<GeminiLoginFlow>) => {
    if (s.done) return;
    s.done = true;
    for (const t of s.timers) clearInterval(t), clearTimeout(t);
    try {
      s.term?.kill();
    } catch {
      /* ignore */
    }
    update(s, patch);
    // keep the entry a while for status queries
    setTimeout(() => flows.delete(s.flow.loginId), 30 * 60 * 1000).unref?.();
  };

  const succeed = (s: LoginState) => {
    const email = cachedEmail(s.home);
    finish(s, {
      status: "success",
      message: email ? `Đã đăng nhập Google: ${email}` : "Đã đăng nhập Google.",
      options: { configDir: s.home },
      ...(email ? { email } : {}),
    });
  };

  async function start(opts: { label?: string; options?: Record<string, string> }, onUpdate: (flow: LoginFlow) => void): Promise<LoginFlow> {
    const loginId = randomUUID();
    const options = opts.options ?? {};
    const home = resolveGeminiHome(options.configDir) ?? newAccountGeminiHome(ctx.config.dataDir, loginId);
    mkdirSync(home, { recursive: true });
    ensureOauthSelected(home);

    const s: LoginState = {
      flow: { loginId, kind: "gemini-cli", status: "pending", instructions: "Đang khởi động Gemini CLI…", ...(opts.label ? { label: opts.label } : {}) },
      term: null,
      home,
      output: "",
      onUpdate,
      timers: [],
      done: false,
    };
    flows.set(loginId, s);

    // already logged in (re-using an existing config dir)
    if (hasOauthCreds(home)) {
      succeed(s);
      return s.flow;
    }

    const bin = resolveGeminiBin(options); // throws a helpful error when the CLI is missing
    const wantBrowser = options.loginMode === "browser";
    const baseEnv = geminiEnv({ ...options, configDir: home });

    let term: Terminal | null = null;
    if (!wantBrowser) {
      term = spawnPty(bin.bin, [...bin.prefix], { ...baseEnv, NO_BROWSER: "true", NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: "xterm-256color" }, home);
    }
    const codeMode = !!term;
    if (!term) {
      // headless: consent prompt on stdin, then the CLI opens the browser itself
      term = spawnPipes(bin.bin, [...bin.prefix, "-o", "text", "-p", "Reply with OK."], { ...baseEnv, NO_BROWSER: undefined }, home);
      term.write("y\n");
    }
    s.term = term;

    s.flow.instructions = codeMode
      ? "Mở liên kết bên dưới, đăng nhập tài khoản Google, sau đó sao chép mã xác thực (authorization code) và dán vào đây."
      : "Trình duyệt sẽ mở trang đăng nhập Google trên máy chạy HipIDE. Hoàn tất đăng nhập ở đó – HipIDE sẽ tự nhận khi xong.";

    term.onData((d) => {
      if (s.done) return;
      s.output = (s.output + stripAnsi(d)).slice(-40_000);
      const urls = s.output.match(URL_RE);
      const url = urls?.[urls.length - 1];
      if (url && url !== s.flow.url) update(s, { url, message: codeMode ? "Đang chờ mã xác thực…" : "Đang chờ đăng nhập trên trình duyệt…" });
      if (/Failed to authenticate with user code/i.test(d)) update(s, { message: "Mã không hợp lệ – hãy mở lại liên kết mới và thử lại." });
    });
    term.onExit((code) => {
      if (s.done) return;
      // the CLI may exit right after writing the credentials
      setTimeout(() => {
        if (s.done) return;
        if (hasOauthCreds(home)) return succeed(s);
        const tail = s.output.trim().split("\n").filter(Boolean).slice(-6).join("\n");
        finish(s, { status: "error", message: `Gemini CLI đã thoát (code ${code}) trước khi đăng nhập xong.${tail ? `\n${tail.slice(-1500)}` : ""}` });
      }, 1500);
    });

    // success detection: the credentials file appears
    let credsSeenAt = 0;
    s.timers.push(
      setInterval(() => {
        if (s.done || !hasOauthCreds(home)) return;
        credsSeenAt ||= Date.now();
        // give the CLI a moment to also cache the account e-mail (google_accounts.json)
        if (cachedEmail(home) || Date.now() - credsSeenAt > 4000) succeed(s);
      }, 700),
    );
    s.timers.push(setTimeout(() => finish(s, { status: "error", message: "Hết thời gian chờ đăng nhập (10 phút)." }), LOGIN_TIMEOUT_MS));

    if (codeMode) {
      // URL normally shows up within a few seconds (npx may need longer the first time)
      s.timers.push(
        setTimeout(() => {
          if (!s.done && !s.flow.url) update(s, { message: "Gemini CLI chưa hiển thị liên kết đăng nhập (có thể đang tải qua npx)…" });
        }, 20_000),
      );
    }
    update(s, {});
    return s.flow;
  }

  async function submit(loginId: ID, code: string): Promise<LoginFlow> {
    const s = flows.get(loginId);
    if (!s) throw new Error("Login flow not found or expired");
    if (s.done) return s.flow;
    if (!code) throw new Error("Vui lòng dán mã xác thực.");
    if (!s.term) throw new Error("Gemini CLI không còn chạy – hãy bắt đầu đăng nhập lại.");
    s.term.write(code.trim() + (s.term.pty ? "\r" : "\n"));
    update(s, { message: "Đang xác minh mã…" });
    return s.flow;
  }

  return { start, submit };
}
