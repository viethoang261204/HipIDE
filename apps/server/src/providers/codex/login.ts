/**
 * Codex (ChatGPT) login for a fresh CODEX_HOME.
 *
 * Primary path – a dedicated `codex app-server` with CODEX_HOME=<configDir> (verified with codex-cli 0.177):
 *   account/login/start {type:"chatgpt"}           → {loginId, authUrl}   (browser OAuth, callback on 127.0.0.1:1455)
 *   account/login/start {type:"chatgptDeviceCode"} → {loginId, verificationUrl, userCode}
 *   ← account/login/completed {loginId, success, error}
 *   account/read → {account:{type:"chatgpt", email, planType}}
 * Fallback – `codex login [--device-auth]`, scraping the URL / code from its output.
 *
 * options.loginMethod = "device" (or deviceAuth = "true") selects the device-code flow (works when the browser is on
 * another machine). For the browser flow, submitLoginCode accepts the final redirect URL
 * (http://127.0.0.1:1455/auth/callback?code=…) pasted by the user and delivers it to the local callback server.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import type { ID, LoginFlow } from "@hipide/shared";
import type { AppContext } from "../../core/context.ts";
import { killTree, spawnCli } from "../util/cli.ts";
import { CodexAppServer } from "./rpc.ts";
import { cliBinOf, codexEnv, newAccountConfigDir, resolveConfigDir, stripAnsi } from "./shared.ts";

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

export type CodexLoginFlow = LoginFlow & { options?: Record<string, string>; email?: string; label?: string };

interface LoginState {
  flow: CodexLoginFlow;
  onUpdate: (f: LoginFlow) => void;
  timer: NodeJS.Timeout;
  finished: boolean;
  server: CodexAppServer | null;
  codexLoginId: string | null;
  child: ChildProcess | null;
}

const URL_RE = /https?:\/\/[^\s\u0007\u001b"'<>]+/g;

export function createCodexLoginManager(ctx: AppContext, onSuccess?: (options: Record<string, string>) => void) {
  const flows = new Map<ID, LoginState>();

  const emit = (st: LoginState) => {
    try {
      st.onUpdate({ ...st.flow });
    } catch (e) {
      ctx.log.warn("[codex] login onUpdate failed", e);
    }
  };

  const finish = (st: LoginState, patch: Partial<CodexLoginFlow>) => {
    if (st.finished) return;
    st.finished = true;
    clearTimeout(st.timer);
    Object.assign(st.flow, patch);
    if (st.server && st.codexLoginId && patch.status !== "success") {
      st.server.request("account/login/cancel", { loginId: st.codexLoginId }, 5000).catch(() => undefined);
    }
    const server = st.server;
    st.server = null;
    setTimeout(() => server?.close(), 1000).unref?.();
    if (st.child) killTree(st.child);
    st.child = null;
    if (patch.status === "success" && st.flow.options) {
      try {
        onSuccess?.(st.flow.options);
      } catch {
        /* ignore */
      }
    }
    emit(st);
    setTimeout(() => flows.delete(st.flow.loginId), 15 * 60 * 1000).unref?.();
  };

  async function viaAppServer(st: LoginState, options: Record<string, string>, device: boolean): Promise<void> {
    const server = new CodexAppServer({ bin: cliBinOf(options), env: codexEnv(options), clientVersion: ctx.config.version, log: (m) => ctx.log.debug(m) });
    st.server = server;
    server.onExit((err) => {
      if (!st.finished && st.server === server) finish(st, { status: "error", message: `Codex login dừng: ${err.message}` });
    });
    const readAccount = async () => {
      const r: any = await server.request("account/read", { refreshToken: false }, 30_000);
      return r?.account ?? null;
    };
    server.onNotification((n) => {
      if (n.method !== "account/login/completed" || st.finished) return;
      const p = n.params ?? {};
      if (st.codexLoginId && p.loginId && p.loginId !== st.codexLoginId) return;
      if (!p.success) {
        finish(st, { status: "error", message: p.error ? `Đăng nhập thất bại: ${p.error}` : "Đăng nhập thất bại." });
        return;
      }
      readAccount()
        .then((acc) => finish(st, { status: "success", email: acc?.email ?? undefined, message: acc?.planType ? `Đã đăng nhập (plan: ${acc.planType})` : "Đã đăng nhập Codex." }))
        .catch(() => finish(st, { status: "success", message: "Đã đăng nhập Codex." }));
    });
    await server.start();

    // already logged in in this CODEX_HOME (e.g. re-adding an existing account)
    const existing = await readAccount().catch(() => null);
    if (existing?.type === "chatgpt") {
      finish(st, { status: "success", email: existing.email ?? undefined, message: "Tài khoản này đã đăng nhập sẵn." });
      return;
    }

    const res: any = await server.request("account/login/start", device ? { type: "chatgptDeviceCode" } : { type: "chatgpt" }, 60_000);
    st.codexLoginId = res?.loginId ?? null;
    if (st.finished) return;
    if (res?.type === "chatgptDeviceCode") {
      Object.assign(st.flow, {
        url: res.verificationUrl,
        code: res.userCode,
        instructions: `Mở ${res.verificationUrl}, đăng nhập ChatGPT và nhập mã ${res.userCode}. (Open the link, sign in and enter the code.)`,
      });
    } else {
      Object.assign(st.flow, {
        url: res?.authUrl,
        instructions:
          "Mở liên kết để đăng nhập ChatGPT trên máy này. Nếu trình duyệt ở máy khác và trang cuối báo lỗi kết nối 127.0.0.1, hãy copy toàn bộ URL của trang đó và dán vào ô mã. (Open the link to sign in; if the final localhost page fails, paste its full URL as the code.)",
      });
    }
    emit(st);
  }

  function viaCli(st: LoginState, options: Record<string, string>, device: boolean) {
    const args = ["login", ...(device ? ["--device-auth"] : [])];
    const child = spawnCli(cliBinOf(options), args, { env: codexEnv(options) });
    st.child = child;
    let out = "";
    const onData = (d: Buffer | string) => {
      out = (out + stripAnsi(String(d))).slice(-20_000);
      const urls = [...out.matchAll(URL_RE)].map((m) => m[0].replace(/[).,]+$/, ""));
      const url = urls.find((u) => /auth\.openai\.com|chatgpt\.com|openai\.com/.test(u)) ?? urls[0];
      const code = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/.exec(out)?.[1];
      let changed = false;
      if (url && url !== st.flow.url) {
        st.flow.url = url;
        changed = true;
      }
      if (code && code !== st.flow.code) {
        st.flow.code = code;
        changed = true;
      }
      if (changed) {
        st.flow.instructions = code ? `Mở ${url ?? "liên kết"} và nhập mã ${code}.` : "Mở liên kết để đăng nhập ChatGPT. (Open the link to sign in.)";
        emit(st);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.stdin?.end();
    child.on("error", (e) => finish(st, { status: "error", message: e.message }));
    child.on("close", (code) => {
      if (st.finished) return;
      if (code === 0) finish(st, { status: "success", message: "Đã đăng nhập Codex." });
      else finish(st, { status: "error", message: `codex login thất bại (exit ${code}): ${out.trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 400)}` });
    });
  }

  async function start(opts: { label?: string; options?: Record<string, string> }, onUpdate: (f: LoginFlow) => void): Promise<LoginFlow> {
    const loginId = randomUUID();
    const options: Record<string, string> = { ...(opts.options ?? {}) };
    const device = options.loginMethod === "device" || options.deviceAuth === "true";
    delete options.loginMethod;
    delete options.deviceAuth;
    const configDir = resolveConfigDir(options.configDir) ?? newAccountConfigDir(ctx.config.dataDir, loginId);
    options.configDir = configDir;

    const flow: CodexLoginFlow = {
      loginId,
      kind: "codex-cli",
      status: "pending",
      instructions: "Đang khởi động Codex login…",
      options: { ...options },
      label: opts.label,
    };
    const st: LoginState = {
      flow,
      onUpdate,
      finished: false,
      server: null,
      codexLoginId: null,
      child: null,
      timer: setTimeout(() => finish(st, { status: "error", message: "Hết thời gian đăng nhập (login timed out)." }), LOGIN_TIMEOUT_MS),
    };
    st.timer.unref?.();
    flows.set(loginId, st);

    try {
      mkdirSync(configDir, { recursive: true });
    } catch (e) {
      finish(st, { status: "error", message: `Không tạo được thư mục ${configDir}: ${(e as Error).message}` });
      return { ...flow };
    }

    try {
      await viaAppServer(st, options, device);
    } catch (e) {
      if ((e as any)?.code === "ENOENT") {
        finish(st, { status: "error", message: (e as Error).message });
        return { ...flow };
      }
      ctx.log.warn(`[codex] app-server login failed, falling back to \`codex login\`: ${(e as Error).message}`);
      const server = st.server;
      st.server = null;
      server?.close();
      if (!st.finished) {
        try {
          viaCli(st, options, device);
        } catch (e2) {
          finish(st, { status: "error", message: (e2 as Error).message });
        }
      }
    }
    // give the CLI fallback a moment to print its URL
    if (!st.finished && !st.flow.url && st.child) await new Promise((r) => setTimeout(r, 2500));
    return { ...st.flow };
  }

  async function submitCode(loginId: ID, code: string): Promise<LoginFlow> {
    const st = flows.get(loginId);
    if (!st) throw new Error("Login flow not found (expired?)");
    if (st.finished) return { ...st.flow };
    const v = code.trim();
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/.*[?&]code=/i.test(v)) {
      try {
        await fetch(v, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
        st.flow.message = "Đã gửi mã, đang hoàn tất…";
      } catch (e) {
        st.flow.message = `Không gửi được URL tới callback cục bộ: ${(e as Error).message}`;
      }
    } else {
      st.flow.message = "Codex không cần nhập mã ở đây. Nếu trang cuối cùng báo lỗi kết nối 127.0.0.1, hãy dán toàn bộ URL của trang đó.";
    }
    emit(st);
    return { ...st.flow };
  }

  return { start, submitCode };
}
