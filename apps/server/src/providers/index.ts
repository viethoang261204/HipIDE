/**
 * Providers module: registry wiring + providers/accounts RPC.
 *
 *   createProviderRegistry(ctx) – registers every provider kind (each in try/catch so one broken provider
 *                                 cannot stop the server).
 *   registerProviderRpc(ctx)    – providers.kinds, accounts.* (CRUD, test, refreshModels, login flows).
 *
 * Login flow contract with account providers (claude-code / codex-cli / gemini-cli):
 *   provider.startLogin(opts, onUpdate) returns a LoginFlow and calls onUpdate on progress.
 *   When a flow reaches status "success":
 *     - if flow.accountId is set, the provider created/updated the account itself → we just test it;
 *     - otherwise we create a ProviderAccount (authMode "account") whose options are
 *       { ...startOptions, ...(flow as any).options } (e.g. { configDir }) and email (flow as any).email,
 *       set flow.accountId and test it.
 */
import { nanoid } from "nanoid";
import type { AccountLimits, ID, LoginFlow, ModelInfo, ProviderAccount, ProviderKind, ProviderKindInfo } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import type { Provider, ProviderRegistry } from "./types.ts";
import { createRegistry, publicAccount, readSecret, secretKey } from "./registry.ts";
import { errorMessage } from "./util/retry.ts";

type Factory = (ctx: AppContext) => Provider;

/**
 * Provider modules are loaded with guarded dynamic imports (top-level await) instead of static imports:
 * a provider file that fails to load (missing optional dependency, syntax error, throws at import) must
 * only disable that provider, never crash the whole server. Types are still checked via `import()`.
 */
const loadErrors = new Map<string, string>();
async function load<T>(file: string, importer: () => Promise<T>): Promise<Partial<T>> {
  try {
    return await importer();
  } catch (e) {
    loadErrors.set(file, errorMessage(e));
    return {};
  }
}

const anthropicMod = await load("anthropic-api.ts", () => import("./anthropic-api.ts"));
const openaiMod = await load("openai-compat.ts", () => import("./openai-compat.ts"));
const geminiMod = await load("gemini.ts", () => import("./gemini.ts"));
const claudeCodeMod = await load("claude-code.ts", () => import("./claude-code.ts"));
const codexMod = await load("codex-cli.ts", () => import("./codex-cli.ts"));

const KIND_ORDER: ProviderKind[] = ["claude-code", "codex-cli", "gemini-cli", "anthropic-api", "openai-compat", "gemini-api"];

export function createProviderRegistry(ctx: AppContext): ProviderRegistry {
  const registry = createRegistry(ctx);
  for (const [file, err] of loadErrors) ctx.log.error(`provider module ${file} failed to load: ${err}`);
  const factories: Array<[string, Factory | undefined]> = [
    ["anthropic-api", anthropicMod.createAnthropicApiProvider],
    ["openai-compat", openaiMod.createOpenAICompatProvider],
    ["gemini-api", geminiMod.createGeminiApiProvider],
    ["gemini-cli", geminiMod.createGeminiCliProvider],
    ["claude-code", claudeCodeMod.createClaudeCodeProvider],
    ["codex-cli", codexMod.createCodexCliProvider],
  ];
  for (const [name, factory] of factories) {
    try {
      if (typeof factory !== "function") throw new Error("factory not exported (module missing or failed to load)");
      registry.register(factory(ctx));
    } catch (e) {
      ctx.log.error(`provider "${name}" failed to register: ${errorMessage(e)}`);
    }
  }
  ctx.log.info(`providers: ${registry.list().map((p) => p.info.kind).join(", ") || "(none)"}`);
  return registry;
}

// ───────────────────────── RPC ─────────────────────────

interface LoginEntry {
  flow: LoginFlow;
  kind: ProviderKind;
  label?: string;
  options?: Record<string, string>;
  finalized: boolean;
  updatedAt: number;
}

const LOGIN_TTL_MS = 60 * 60 * 1000;

export function registerProviderRpc(ctx: AppContext): void {
  const { rpc, repos, bus, secrets, log } = ctx;
  const providers = () => ctx.providers;

  const mustGet = (id: ID): ProviderAccount => {
    const a = repos.accounts.get(id);
    if (!a) throw new RpcError("not_found", `Account ${id} not found`);
    return a;
  };
  const emitAccount = (a: ProviderAccount): ProviderAccount => {
    const pub = publicAccount(ctx, a);
    bus.emit("account.updated", pub);
    return pub;
  };
  const safeUpdate = (id: ID, patch: Partial<Omit<ProviderAccount, "id" | "createdAt">>): ProviderAccount | null => {
    if (!repos.accounts.get(id)) return null; // removed meanwhile
    return repos.accounts.update(id, patch);
  };

  // serialise test/refresh per account so concurrent calls don't interleave status writes
  const inflight = new Map<ID, Promise<ProviderAccount>>();

  async function doRefresh(id: ID, mode: "test" | "models"): Promise<ProviderAccount> {
    const acc = mustGet(id);
    let provider: Provider;
    try {
      provider = providers().get(acc.kind);
    } catch (e) {
      const u = safeUpdate(id, { status: "error", statusMessage: errorMessage(e) });
      return u ? emitAccount(u) : publicAccount(ctx, acc);
    }
    const full = providers().accountWithSecret(id);
    let status = acc.status;
    let statusMessage: string | undefined = acc.statusMessage;
    let email = acc.email;
    let models: ModelInfo[] = acc.models ?? [];

    if (mode === "test") {
      try {
        const r = await provider.test(full);
        status = r.ok ? "connected" : "error";
        statusMessage = r.message;
        if (r.email) email = r.email;
      } catch (e) {
        status = "error";
        statusMessage = errorMessage(e);
      }
    }
    if (mode === "models" || status === "connected") {
      try {
        const listed = await provider.listModels({ ...full, email });
        if (listed.length) models = dedupeModels(listed);
        if (mode === "models" && acc.status !== "connected" && listed.length) {
          status = "connected";
          statusMessage = statusMessage && acc.status === "error" ? undefined : statusMessage;
        }
      } catch (e) {
        const m = errorMessage(e);
        if (mode === "models") {
          if (!models.length) {
            status = "error";
            statusMessage = `Không lấy được danh sách model: ${m}`;
          } else statusMessage = `Không làm mới được model (giữ danh sách cũ): ${m}`;
        } else log.warn(`listModels failed for account ${id}: ${m}`);
      }
    }
    const patch: Partial<ProviderAccount> = { status, statusMessage, email, models };
    if (!acc.defaultModel && models.length && status === "connected") patch.defaultModel = models[0]!.id;
    const updated = safeUpdate(id, patch);
    return updated ? emitAccount(updated) : publicAccount(ctx, acc);
  }

  function refresh(id: ID, mode: "test" | "models"): Promise<ProviderAccount> {
    const prev = inflight.get(id) ?? Promise.resolve(null as unknown as ProviderAccount);
    const next = prev.catch(() => undefined).then(() => doRefresh(id, mode));
    inflight.set(id, next);
    const clear = () => {
      if (inflight.get(id) === next) inflight.delete(id);
    };
    next.then(clear, clear);
    return next;
  }

  function refreshInBackground(id: ID): void {
    refresh(id, "test").catch((e) => log.warn(`account ${id} background test failed: ${errorMessage(e)}`));
  }

  rpc.register("providers.kinds", () => {
    const infos: ProviderKindInfo[] = providers()
      .list()
      .map((p) => p.info);
    return infos.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  });

  rpc.register("accounts.list", () => repos.accounts.list().map((a) => publicAccount(ctx, a)));

  rpc.register("accounts.create", (p) => {
    if (!p || !p.kind) throw new RpcError("invalid_params", "kind is required");
    const provider = providers().get(p.kind);
    const authMode = p.authMode ?? provider.info.authModes[0] ?? "api-key";
    if (!provider.info.authModes.includes(authMode)) {
      throw new RpcError("invalid_params", `${provider.info.displayName} does not support auth mode "${authMode}"`);
    }
    const apiKey = p.apiKey?.trim();
    const baseUrl = normalizeBaseUrl(p.baseUrl);
    const created = repos.accounts.create({
      kind: p.kind,
      label: (p.label ?? "").trim() || provider.info.displayName,
      authMode,
      baseUrl,
      hasSecret: !!apiKey,
      options: cleanOptions(p.options),
      status: "unknown",
      statusMessage: "Đang kiểm tra kết nối…",
      models: [],
      defaultModel: p.defaultModel?.trim() || undefined,
    });
    if (apiKey) secrets.set(secretKey(created.id), apiKey);
    const pub = emitAccount(created);
    refreshInBackground(created.id);
    return pub;
  });

  rpc.register("accounts.update", (p) => {
    const acc = mustGet(p.id);
    const patch = p.patch ?? {};
    const upd: Partial<Omit<ProviderAccount, "id" | "createdAt">> = {};
    let retest = false;
    if (patch.label !== undefined) upd.label = patch.label.trim() || acc.label;
    if (patch.baseUrl !== undefined) {
      upd.baseUrl = normalizeBaseUrl(patch.baseUrl);
      retest ||= upd.baseUrl !== acc.baseUrl;
    }
    if (patch.options !== undefined) {
      upd.options = cleanOptions(patch.options);
      retest ||= JSON.stringify(upd.options ?? {}) !== JSON.stringify(acc.options ?? {});
    }
    if (patch.defaultModel !== undefined) upd.defaultModel = patch.defaultModel.trim() || undefined;
    if (patch.apiKey !== undefined) {
      const key = patch.apiKey.trim();
      if (key) secrets.set(secretKey(acc.id), key);
      else secrets.delete(secretKey(acc.id));
      upd.hasSecret = !!key;
      retest = true;
    }
    if (retest) {
      upd.status = "unknown";
      upd.statusMessage = "Đang kiểm tra kết nối…";
    }
    const updated = repos.accounts.update(acc.id, upd);
    const pub = emitAccount(updated);
    if (retest) refreshInBackground(acc.id);
    return pub;
  });

  rpc.register("accounts.remove", (p) => {
    const acc = mustGet(p.id);
    repos.accounts.remove(acc.id);
    try {
      secrets.delete(secretKey(acc.id));
    } catch (e) {
      log.warn(`could not delete secret of account ${acc.id}: ${errorMessage(e)}`);
    }
    // detach agents that pointed at this account (they fall back to the default account)
    try {
      const affected = repos.agents.list().filter((a) => a.accountId === acc.id);
      for (const a of affected) repos.agents.update(a.id, { accountId: null, model: null, updatedAt: Date.now() });
      if (affected.length) bus.emit("agents.updated", repos.agents.list());
      const s = repos.settings.get();
      if (s.defaultAccountId === acc.id) bus.emit("settings.updated", repos.settings.update({ defaultAccountId: null }));
      if (repos.kv.get<string>("settings.defaultAccountId") === acc.id) repos.kv.delete("settings.defaultAccountId");
    } catch (e) {
      log.warn(`account ${acc.id} removed but cleanup failed: ${errorMessage(e)}`);
    }
    bus.emit("account.removed", { id: acc.id });
    return { ok: true as const };
  });

  rpc.register("accounts.test", (p) => {
    mustGet(p.id);
    return refresh(p.id, "test");
  });

  rpc.register("accounts.refreshModels", (p) => {
    mustGet(p.id);
    return refresh(p.id, "models");
  });

  // ── interactive login flows ──
  const flows = new Map<ID, LoginEntry>();

  const gc = setInterval(() => {
    const now = Date.now();
    for (const [id, e] of flows) if (now - e.updatedAt > LOGIN_TTL_MS) flows.delete(id);
  }, 5 * 60 * 1000);
  gc.unref?.();

  function handleFlow(flow: LoginFlow, start: { kind: ProviderKind; label?: string; options?: Record<string, string> }): LoginFlow {
    if (!flow || !flow.loginId) return flow;
    let entry = flows.get(flow.loginId);
    if (!entry) {
      entry = { flow, kind: start.kind, label: start.label, options: start.options, finalized: false, updatedAt: Date.now() };
      flows.set(flow.loginId, entry);
    }
    // keep an accountId we assigned earlier if the provider's later update omits it
    const merged: LoginFlow = { ...entry.flow, ...flow, kind: flow.kind ?? start.kind, accountId: flow.accountId ?? entry.flow.accountId };
    entry.flow = merged;
    entry.updatedAt = Date.now();

    if (merged.status === "success" && !entry.finalized) {
      entry.finalized = true;
      try {
        if (merged.accountId && repos.accounts.get(merged.accountId)) {
          refreshInBackground(merged.accountId);
        } else {
          const extra = flow as LoginFlow & { options?: Record<string, string>; email?: string; label?: string };
          let provider: Provider | null = null;
          try {
            provider = providers().get(entry.kind);
          } catch {
            /* handled below by label fallback */
          }
          const email = typeof extra.email === "string" ? extra.email : undefined;
          const baseLabel = entry.label?.trim() || extra.label || provider?.info.displayName || entry.kind;
          const created = repos.accounts.create({
            kind: entry.kind,
            label: email && !entry.label?.trim() ? `${baseLabel} (${email})` : baseLabel,
            authMode: "account",
            hasSecret: false,
            email,
            options: cleanOptions({ ...(entry.options ?? {}), ...(extra.options ?? {}) }),
            status: "unknown",
            statusMessage: "Đang kiểm tra đăng nhập…",
            models: [],
          });
          merged.accountId = created.id;
          emitAccount(created);
          refreshInBackground(created.id);
        }
      } catch (e) {
        merged.status = "error";
        merged.message = `Đăng nhập thành công nhưng không tạo được tài khoản: ${errorMessage(e)}`;
        log.error(merged.message);
      }
    }
    bus.emit("login.updated", merged);
    return merged;
  }

  rpc.register("accounts.login.start", async (p) => {
    const provider = providers().get(p.kind);
    if (!provider.info.supportsLogin || !provider.startLogin) {
      throw new RpcError("unsupported", `${provider.info.displayName} không hỗ trợ đăng nhập trực tiếp – hãy dùng API key.`);
    }
    const start = { kind: p.kind, label: p.label, options: cleanOptions(p.options) };
    try {
      const flow = await provider.startLogin({ label: p.label, options: start.options }, (f) => {
        try {
          handleFlow(f, start);
        } catch (e) {
          log.warn(`login update handling failed: ${errorMessage(e)}`);
        }
      });
      return handleFlow(flow, start);
    } catch (e) {
      if (e instanceof RpcError) throw e;
      const failed: LoginFlow = { loginId: nanoid(), kind: p.kind, status: "error", instructions: "", message: errorMessage(e) };
      flows.set(failed.loginId, { flow: failed, kind: p.kind, finalized: true, updatedAt: Date.now() });
      bus.emit("login.updated", failed);
      return failed;
    }
  });

  rpc.register("accounts.login.status", (p) => {
    const e = flows.get(p.loginId);
    if (!e) throw new RpcError("not_found", "Login flow not found or expired");
    return e.flow;
  });

  rpc.register("accounts.login.submit", async (p) => {
    const e = flows.get(p.loginId);
    if (!e) throw new RpcError("not_found", "Login flow not found or expired");
    const provider = providers().get(e.kind);
    if (!provider.submitLoginCode) throw new RpcError("unsupported", `${provider.info.displayName} does not accept login codes`);
    try {
      const flow = await provider.submitLoginCode(p.loginId, (p.code ?? "").trim());
      return handleFlow(flow, { kind: e.kind, label: e.label, options: e.options });
    } catch (err) {
      return handleFlow({ ...e.flow, status: "error", message: errorMessage(err) }, { kind: e.kind, label: e.label, options: e.options });
    }
  });

  const limitCache = new Map<string, AccountLimits>();
  const limitPending = new Map<string, Promise<AccountLimits>>();
  const readLimits = (accountId: string): Promise<AccountLimits> => {
    const running = limitPending.get(accountId);
    if (running) return running;
    const p = (async (): Promise<AccountLimits> => {
      try {
        const account = providers().accountWithSecret(accountId);
        const r = await providers().get(account.kind).limits!(account);
        return { accountId, plan: r?.plan, windows: r?.windows ?? [], checkedAt: Date.now() };
      } catch (e) {
        return { accountId, windows: [], error: errorMessage(e).slice(0, 300), checkedAt: Date.now() };
      }
    })();
    limitPending.set(accountId, p);
    void p.then((l) => {
      limitPending.delete(accountId);
      limitCache.set(accountId, l);
    });
    return p;
  };
  rpc.register("usage.limits", (p) =>
    Promise.all(
      repos.accounts
        .list()
        .filter((a) => a.authMode === "account" && a.status !== "disconnected" && !!providers().get(a.kind).limits)
        .map((a) => {
          const hit = limitCache.get(a.id);
          return hit && !p?.refresh && Date.now() - hit.checkedAt < 60_000 ? hit : readLimits(a.id);
        }),
    ),
  );

  // re-validate accounts whose status is unknown at startup (e.g. server restarted mid-test)
  setTimeout(() => {
    for (const a of repos.accounts.list()) {
      if (a.status === "unknown" && (a.hasSecret || readSecret(ctx, a.id) || a.authMode === "account")) refreshInBackground(a.id);
    }
  }, 1500).unref?.();
}

// ───────────────────────── helpers ─────────────────────────

function normalizeBaseUrl(u: string | undefined): string | undefined {
  const s = (u ?? "").trim();
  if (!s) return undefined;
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
  return withProto.replace(/\/+$/, "");
}

function cleanOptions(o: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!o) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!k || v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) out[k.trim()] = s;
  }
  return Object.keys(out).length ? out : undefined;
}

function dedupeModels(models: ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  return models.filter((m) => m && m.id && !seen.has(m.id) && (seen.add(m.id), true));
}
