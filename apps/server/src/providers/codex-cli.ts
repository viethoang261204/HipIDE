/**
 * "codex-cli" provider: the user's own ChatGPT plan through the official, logged-in Codex CLI.
 * Self-executes tools; HipIDE host tools are attached as the `hipide` MCP server (streamable HTTP).
 *
 * Transport: one `codex app-server` (stdio JSON-RPC) per account, started lazily and restarted after a crash
 * (providers/codex/pool.ts, run.ts). Fallback when the app-server is unusable: `codex exec --json` (exec.ts).
 *
 * Multi-account: account.options.configDir = CODEX_HOME ("" / "default" = the normal ~/.codex login).
 * New logins get <dataDir>/accounts/<id>/codex. Other options: binPath, reasoningEffort, loginMethod ("device"),
 * keepApiKeyEnv, transport ("exec" forces the fallback).
 */
import type { LimitWindow, ModelInfo } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import type { AccountWithSecret, Provider } from "./types.ts";
import { runExecTurn } from "./codex/exec.ts";
import { createCodexLoginManager } from "./codex/login.ts";
import { CodexPool } from "./codex/pool.ts";
import { MethodNotSupported, runAppServerTurn } from "./codex/run.ts";
import { FALLBACK_MODELS, accountOptions, loginStatus } from "./codex/shared.ts";

export function createCodexCliProvider(ctx: AppContext): Provider {
  const pool = new CodexPool(ctx.log, ctx.config.version);
  const login = createCodexLoginManager(ctx, (options) => pool.reset(options));

  async function withServer<T>(account: AccountWithSecret, fn: (lease: Awaited<ReturnType<CodexPool["acquire"]>>) => Promise<T>): Promise<T> {
    const lease = await pool.acquire(accountOptions(account));
    try {
      return await fn(lease);
    } finally {
      lease.release();
    }
  }

  return {
    info: {
      kind: "codex-cli",
      displayName: "Codex CLI (ChatGPT)",
      authModes: ["account"],
      description: "Dùng gói ChatGPT (Plus/Pro/Business…) của bạn qua Codex CLI đã đăng nhập. Hỗ trợ nhiều tài khoản (mỗi tài khoản một CODEX_HOME).",
      selfExecutesTools: true,
      supportsLogin: true,
    },

    async listModels(account) {
      try {
        const models = await withServer(account, async ({ server }) => {
          const out: ModelInfo[] = [];
          let cursor: string | null = null;
          for (let page = 0; page < 10; page++) {
            const res: any = await server.request("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) }, 30_000);
            for (const m of res?.data ?? []) {
              if (m?.hidden) continue;
              const id = String(m.model ?? m.id);
              const info: ModelInfo = {
                id,
                label: String(m.displayName || id),
                supportsTools: true,
                supportsVision: Array.isArray(m.inputModalities) ? m.inputModalities.includes("image") : true,
              };
              if (m.isDefault) out.unshift(info);
              else out.push(info);
            }
            cursor = res?.nextCursor ?? null;
            if (!cursor) break;
          }
          return out;
        });
        if (models.length) return models;
      } catch (e) {
        ctx.log.debug(`[codex] model/list failed: ${(e as Error).message}`);
      }
      return FALLBACK_MODELS.map((m) => ({ ...m }));
    },

    async test(account) {
      const options = accountOptions(account);
      let status: Awaited<ReturnType<typeof loginStatus>>;
      try {
        status = await loginStatus(options);
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
      if (!status.loggedIn) {
        return { ok: false, message: `Chưa đăng nhập Codex cho tài khoản này (${status.message}). Hãy đăng nhập lại.` };
      }
      // email + plan via the app-server (no model call)
      try {
        const info = await withServer(account, async ({ server }) => (await server.request("account/read", { refreshToken: false }, 30_000)) as any);
        const acc = info?.account;
        if (acc?.type === "chatgpt") {
          return { ok: true, email: acc.email ?? undefined, message: [acc.planType && `plan: ${acc.planType}`, acc.workspaceName].filter(Boolean).join(" · ") || status.message };
        }
        if (acc?.type === "apiKey") return { ok: true, message: "Logged in with an API key (not a ChatGPT plan)" };
      } catch (e) {
        ctx.log.debug(`[codex] account/read failed: ${(e as Error).message}`);
      }
      return { ok: true, message: status.message };
    },

    startLogin(opts, onUpdate) {
      return login.start(opts, onUpdate);
    },

    submitLoginCode(loginId, code) {
      return login.submitCode(loginId, code);
    },

    async limits(account) {
      const res: any = await withServer(account, ({ server }) => server.request("account/rateLimits/read", undefined, 30_000));
      const r = res?.rateLimits;
      if (!r) return null;
      const windows: LimitWindow[] = [];
      for (const id of ["primary", "secondary"] as const) {
        const w = r[id];
        if (!w || w.usedPercent == null) continue;
        const mins = Number(w.windowDurationMins) || 0;
        const label = mins >= 10_000 && mins <= 10_200 ? "Tuần" : mins >= 1440 ? `${Math.round(mins / 1440)} ngày` : mins ? `${Math.round(mins / 60)} giờ` : id;
        windows.push({ id, label, usedPercent: Number(w.usedPercent), ...(w.resetsAt ? { resetsAt: Number(w.resetsAt) * 1000 } : {}) });
      }
      return { plan: r.planType ?? undefined, windows };
    },

    async run(input, onEvent) {
      const options = accountOptions(input.account);
      if (options.transport !== "exec") {
        let lease: Awaited<ReturnType<CodexPool["acquire"]>> | null = null;
        try {
          lease = await pool.acquire(options);
        } catch (e) {
          if ((e as any)?.code === "ENOENT" || input.signal.aborted) {
            onEvent({ type: "error", message: (e as Error).message });
            onEvent({ type: "done", stopReason: input.signal.aborted ? "cancelled" : "error" });
            return;
          }
          ctx.log.warn(`[codex] app-server unavailable, using \`codex exec --json\`: ${(e as Error).message}`);
          onEvent({ type: "activity", text: "codex app-server unavailable – using codex exec" });
        }
        if (lease) {
          try {
            await runAppServerTurn(ctx, lease, input, onEvent);
            return;
          } catch (e) {
            if (!(e instanceof MethodNotSupported)) throw e;
            ctx.log.warn(`[codex] app-server lacks the thread API, using \`codex exec --json\`: ${e.message}`);
          } finally {
            lease.release();
          }
        }
      }
      await runExecTurn(ctx, input, onEvent);
    },
  };
}
