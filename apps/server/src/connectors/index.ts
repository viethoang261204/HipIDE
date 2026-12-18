/**
 * Connector service: link resolution (Google multi-account → GitHub → generic web), connector CRUD RPC,
 * MCP client management and the `github_read` tool.
 */
import type { Connector, ID, ResolvedLink } from "@hipide/shared";
import { RpcError, type AppContext, type ConnectorService } from "../core/context.ts";
import { createGoogleConnector, type GoogleConnector } from "./google/index.ts";
import { createGithubConnector, type GithubConnector } from "./github.ts";
import { createMcpManager, type McpManager } from "./mcp.ts";
import { createWebConnector, type WebConnector } from "./web.ts";
import { assertHttpUrl, TtlLru } from "./util/http.ts";

export const DEFAULT_MAX_CHARS = 40_000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX = 100;

interface Internals {
  google: GoogleConnector;
  github: GithubConnector;
  web: WebConnector;
  mcp: McpManager;
  cache: TtlLru<ResolvedLink>;
}

/** module-private handles so registerConnectorRpc can reach the sub-connectors created by the factory */
const internals = new WeakMap<AppContext, Internals>();

function normalizeUrl(raw: string): string {
  const s = (raw ?? "").trim().replace(/^<|>$/g, "");
  // bare "github.com/x/y" or "docs.google.com/..." → https
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && /^[\w-]+(\.[\w-]+)+(\/|$)/.test(s)) return `https://${s}`;
  return s;
}

export function createConnectorService(ctx: AppContext): ConnectorService {
  const google = createGoogleConnector(ctx);
  const github = createGithubConnector(ctx);
  const web = createWebConnector();
  const mcp = createMcpManager(ctx);
  const cache = new TtlLru<ResolvedLink>(CACHE_MAX, CACHE_TTL_MS);
  const inflight = new Map<string, Promise<ResolvedLink>>();
  internals.set(ctx, { google, github, web, mcp, cache });

  // any connector change may alter which account can read a link → drop cached results
  ctx.bus.on("connector.updated", () => cache.clear());
  ctx.bus.on("connector.removed", () => cache.clear());

  async function doResolve(url: string, preferConnectorId: ID | undefined, maxChars: number): Promise<ResolvedLink> {
    if (google.canHandle(url)) return google.resolve(url, { preferConnectorId, maxChars });
    if (github.canHandle(url)) {
      const r = await github.resolve(url, { preferConnectorId, maxChars });
      if (r) return r;
      // a GitHub page we don't model (wiki, releases, actions…) → plain web fetch
    }
    return web.resolve(url, { maxChars });
  }

  const service: ConnectorService = {
    async resolveLink(rawUrl, opts) {
      const url = normalizeUrl(rawUrl);
      try {
        assertHttpUrl(url);
      } catch (e) {
        throw new RpcError("bad_url", (e as Error).message);
      }
      const maxChars = opts?.maxChars && opts.maxChars > 0 ? Math.floor(opts.maxChars) : DEFAULT_MAX_CHARS;
      const key = `${opts?.preferConnectorId ?? ""}|${maxChars}|${url}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const pending = inflight.get(key);
      if (pending) return pending;
      const p = (async () => {
        try {
          const r = await doResolve(url, opts?.preferConnectorId, maxChars);
          cache.set(key, r);
          return r;
        } catch (e) {
          if (e instanceof RpcError) throw e;
          throw new RpcError("fetch_failed", (e as Error)?.message ?? String(e));
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, p);
      return p;
    },

    list() {
      return ctx.repos.connectors.list();
    },

    async refreshMcpTools() {
      try {
        await mcp.refreshAll();
      } catch (e) {
        ctx.log.warn("mcp: refresh failed", (e as Error)?.message ?? e);
      }
    },

    mcpServerConfigs() {
      try {
        return mcp.serverConfigs();
      } catch (e) {
        ctx.log.warn("mcp: serverConfigs failed", (e as Error)?.message ?? e);
        return [];
      }
    },
  };

  registerGithubTool(ctx, service);
  return service;
}

function registerGithubTool(ctx: AppContext, service: ConnectorService) {
  ctx.tools.register({
    name: "github_read",
    description:
      "Read GitHub content with the user's connected GitHub accounts (falls back to anonymous access for public repos): " +
      "a repository overview (metadata, README, file tree), a file or directory (github.com/<owner>/<repo>/blob|tree/<ref>/<path>), " +
      "an issue or pull request with comments (PRs include the diff), a commit with its diff, a gist, or a raw.githubusercontent.com file. " +
      "Pass a full GitHub URL, or `repo` (\"owner/name\") with optional `path` and `ref`.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "GitHub URL (repo, blob, tree, issue, pull, commit, gist, raw)" },
        repo: { type: "string", description: "owner/name – used when url is omitted" },
        path: { type: "string", description: "file or directory path inside the repo (with repo)" },
        ref: { type: "string", description: "branch, tag or commit (with repo; default: default branch)" },
        maxChars: { type: "number", description: `maximum characters to return (default ${DEFAULT_MAX_CHARS})` },
      },
    },
    readOnly: true,
    category: "connector",
    summarize: (input: any) => `Read GitHub ${input?.url ?? [input?.repo, input?.path].filter(Boolean).join("/")}`,
    async execute(input: any) {
      let url = typeof input?.url === "string" ? input.url.trim() : "";
      if (!url) {
        const repo = typeof input?.repo === "string" ? input.repo.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "") : "";
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { content: "Provide `url` or `repo` as \"owner/name\".", isError: true };
        const path = typeof input?.path === "string" ? input.path.trim().replace(/^\/+|\/+$/g, "") : "";
        const ref = typeof input?.ref === "string" && input.ref.trim() ? input.ref.trim() : "";
        if (!path && !ref) url = `https://github.com/${repo}`;
        else url = `https://github.com/${repo}/tree/${ref || "HEAD"}${path ? `/${path}` : ""}`;
      }
      const internal = internals.get(ctx);
      if (!internal) return { content: "Connector service is not initialised", isError: true };
      const norm = normalizeUrl(url);
      if (!internal.github.canHandle(norm)) return { content: `Not a GitHub URL: ${url} (use read_link for other sites)`, isError: true };
      const maxChars = typeof input?.maxChars === "number" && input.maxChars > 0 ? Math.min(Math.floor(input.maxChars), 200_000) : DEFAULT_MAX_CHARS;
      try {
        const r = await service.resolveLink(norm, { maxChars });
        const via = r.via.email ? ` (via ${r.via.email})` : "";
        return { content: `# ${r.title}${via}\nURL: ${r.url}\n\n${r.content}` };
      } catch (e) {
        return { content: (e as Error).message, isError: true };
      }
    },
  });
}

// ───────────────────────── RPC ─────────────────────────

export function registerConnectorRpc(ctx: AppContext): void {
  const get = (): Internals => {
    const i = internals.get(ctx);
    if (!i) throw new RpcError("not_ready", "Connector service is not initialised");
    return i;
  };
  const mustGet = (id: ID): Connector => {
    const c = ctx.repos.connectors.get(id);
    if (!c) throw new RpcError("not_found", `Connector ${id} not found`);
    return c;
  };

  ctx.rpc.register("connectors.list", () => ctx.repos.connectors.list());

  ctx.rpc.register("connectors.remove", async ({ id }) => {
    const c = mustGet(id);
    if (c.kind === "mcp") {
      try {
        await get().mcp.remove(id);
      } catch (e) {
        ctx.log.warn(`mcp: closing "${c.label}" failed`, (e as Error)?.message);
      }
      // belt and braces: unregister any tool names the connector advertised
      for (const name of c.tools ?? []) if (name.startsWith("mcp__")) ctx.tools.unregister(name);
    }
    ctx.secrets.delete(`connector:${id}`);
    ctx.repos.connectors.remove(id);
    get().cache.clear();
    ctx.bus.emit("connector.removed", { id });
    ctx.log.info(`connector removed: ${c.kind} "${c.label}"`);
    return { ok: true as const };
  });

  ctx.rpc.register("connectors.update", async ({ id, patch }) => {
    const c = mustGet(id);
    if (!patch || typeof patch !== "object") throw new RpcError("bad_request", "patch is required");
    if (c.kind === "mcp") return get().mcp.update(id, patch);
    const p: Partial<Omit<Connector, "id" | "createdAt">> = {};
    if (patch.label !== undefined) {
      const label = String(patch.label).trim();
      if (!label) throw new RpcError("bad_request", "Name cannot be empty");
      p.label = label;
    }
    if (patch.enabled !== undefined) p.enabled = Boolean(patch.enabled);
    if (patch.config !== undefined) {
      if (!patch.config || typeof patch.config !== "object") throw new RpcError("bad_request", "config must be an object");
      p.config = { ...(c.config ?? {}), ...patch.config };
    }
    const updated = ctx.repos.connectors.update(id, p);
    get().cache.clear();
    ctx.bus.emit("connector.updated", updated);
    return updated;
  });

  ctx.rpc.register("connectors.google.start", () => get().google.startAuth());

  ctx.rpc.register("connectors.google.config", (params) => {
    const g = get().google;
    const clientId = typeof params?.clientId === "string" ? params.clientId : undefined;
    const clientSecret = typeof params?.clientSecret === "string" ? params.clientSecret : undefined;
    if (clientId !== undefined || clientSecret !== undefined) return g.setConfig({ clientId, clientSecret });
    return g.getConfig();
  });

  ctx.rpc.register("connectors.github.add", ({ token, label }) => get().github.add({ token, label }));

  ctx.rpc.register("connectors.mcp.add", ({ label, config }) => get().mcp.add(label, config));

  ctx.rpc.register("connectors.mcp.test", async ({ id }) => {
    const c = mustGet(id);
    if (c.kind !== "mcp") throw new RpcError("bad_request", `Connector "${c.label}" is not an MCP server`);
    return get().mcp.connect(id);
  });

  ctx.rpc.register("links.resolve", ({ url, preferConnectorId }) => {
    if (typeof url !== "string" || !url.trim()) throw new RpcError("bad_request", "url is required");
    return ctx.connectors.resolveLink(url, { preferConnectorId });
  });
}
