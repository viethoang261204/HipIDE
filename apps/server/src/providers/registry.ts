/**
 * In-memory provider registry (ProviderRegistry implementation) + account helpers shared by the
 * providers RPC module. Other modules use it only through `ctx.providers`.
 *
 *   createRegistry(ctx)            – empty ProviderRegistry; `accountWithSecret(id)` decrypts ctx.secrets `account:<id>`.
 *   publicAccount(ctx, account)    – the account as sent to clients: hasSecret recomputed, never contains a secret.
 *   secretKey(id)                  – "account:<id>".
 */
import type { ID, ProviderAccount, ProviderKind } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import type { AccountWithSecret, Provider, ProviderRegistry } from "./types.ts";

export const secretKey = (id: ID) => `account:${id}`;

export function readSecret(ctx: AppContext, id: ID): string | null {
  try {
    return ctx.secrets.get(secretKey(id));
  } catch (e) {
    ctx.log.warn(`could not decrypt secret for account ${id}`, e instanceof Error ? e.message : e);
    return null;
  }
}

export function publicAccount(ctx: AppContext, account: ProviderAccount): ProviderAccount {
  const { secret: _drop, ...rest } = account as ProviderAccount & { secret?: unknown };
  return { ...rest, hasSecret: !!readSecret(ctx, account.id), models: rest.models ?? [] };
}

export function createRegistry(ctx: AppContext): ProviderRegistry {
  const providers = new Map<ProviderKind, Provider>();
  return {
    register(p: Provider) {
      if (!p || !p.info || !p.info.kind) throw new Error("invalid provider (missing info.kind)");
      if (providers.has(p.info.kind)) ctx.log.warn(`provider ${p.info.kind} registered twice – replacing`);
      providers.set(p.info.kind, p);
    },
    get(kind: ProviderKind): Provider {
      const p = providers.get(kind);
      if (!p) throw new RpcError("provider_unavailable", `Provider "${kind}" is not available on this server (failed to load or not installed).`);
      return p;
    },
    list(): Provider[] {
      return [...providers.values()];
    },
    accountWithSecret(accountId: ID): AccountWithSecret {
      const acc = ctx.repos.accounts.get(accountId);
      if (!acc) throw new RpcError("not_found", `Account ${accountId} not found`);
      const secret = readSecret(ctx, accountId);
      return { ...acc, hasSecret: !!secret, secret };
    },
  };
}
