/**
 * MCP client manager: connects to user-configured MCP servers (stdio or HTTP),
 * exposes their tools in ctx.tools as `mcp__<slug>__<tool>`, and hands configs to CLI agents.
 *
 * Connector.config (visible to the UI) = { transport, command, args, cwd, url, env, headers, httpMode }
 * where env/headers VALUES are masked; the real values live in ctx.secrets "connector:<id>" as JSON {env, headers}.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Connector, ID } from "@hipide/shared";
import { RpcError, type AppContext } from "../core/context.ts";
import type { Tool, ToolResult } from "../tools/types.ts";

export const MASK = "••••••••";
const CONNECT_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
const MAX_TOOL_NAME = 64;

export interface McpConfig {
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** discovered: which HTTP flavour worked last time */
  httpMode?: "streamable" | "sse";
}

interface Live {
  client: Client;
  closing: boolean;
  toolNames: string[];
  stderrTail: string;
}

export interface McpManager {
  add(label: string, rawConfig: Record<string, unknown>): Promise<Connector>;
  /** (re)connect and re-register tools; never throws for server errors (status=error instead) */
  connect(id: ID): Promise<Connector>;
  disconnect(id: ID, opts?: { status?: Connector["status"]; statusMessage?: string }): Promise<void>;
  /** apply a connectors.update patch for an MCP connector */
  update(id: ID, patch: { label?: string; enabled?: boolean; config?: Record<string, unknown> }): Promise<Connector>;
  remove(id: ID): Promise<void>;
  refreshAll(): Promise<void>;
  serverConfigs(): Array<{ name: string; config: Record<string, unknown> }>;
  shutdown(): Promise<void>;
}

// ───────────────────────── helpers ─────────────────────────

/** split a command line respecting simple quotes: npx -y "@scope/pkg" 'C:\a b' */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

function strRecord(v: unknown, field: string): Record<string, string> | undefined {
  if (v == null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new RpcError("bad_config", `${field} must be an object of string values`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!k.trim()) continue;
    out[k.trim()] = val == null ? "" : String(val);
  }
  return out;
}

/** Validate + normalise user input into a McpConfig (with real env/header values). */
export function normalizeConfig(raw: Record<string, unknown>): McpConfig {
  if (!raw || typeof raw !== "object") throw new RpcError("bad_config", "MCP config is required");
  let transport = raw.transport as string | undefined;
  const typeAlias = raw.type as string | undefined; // accept Claude-style {type:"stdio"|"http"|"sse"}
  if (!transport && typeAlias) transport = typeAlias === "stdio" ? "stdio" : "http";
  if (!transport) transport = raw.url ? "http" : "stdio";
  if (transport === "sse" || transport === "streamable-http" || transport === "streamableHttp") transport = "http";

  if (transport === "stdio") {
    let command = typeof raw.command === "string" ? raw.command.trim() : "";
    let args: string[] = Array.isArray(raw.args) ? (raw.args as unknown[]).map((a) => String(a)) : typeof raw.args === "string" ? splitCommandLine(raw.args) : [];
    if (!command) throw new RpcError("bad_config", "stdio MCP server needs a command (e.g. npx)");
    // whole command line pasted into `command`
    if (!args.length && /\s/.test(command) && !existsSync(command)) {
      const parts = splitCommandLine(command);
      command = parts[0]!;
      args = parts.slice(1);
    }
    const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
    return { transport: "stdio", command, args, env: strRecord(raw.env, "env") ?? {}, cwd };
  }
  if (transport === "http") {
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new RpcError("bad_config", `Invalid MCP server URL: ${url || "(empty)"}`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new RpcError("bad_config", "MCP server URL must be http(s)");
    const httpMode = typeAlias === "sse" || raw.transport === "sse" ? "sse" : raw.httpMode === "sse" || raw.httpMode === "streamable" ? (raw.httpMode as "sse" | "streamable") : undefined;
    return { transport: "http", url: u.href, headers: strRecord(raw.headers, "headers") ?? {}, httpMode };
  }
  throw new RpcError("bad_config", `Unknown MCP transport "${transport}" (use "stdio" or "http")`);
}

export function slugify(label: string): string {
  const s = label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  return s || "server";
}

function toolName(slug: string, tool: string): string {
  const t = tool.replace(/[^a-zA-Z0-9_-]+/g, "_");
  const full = `mcp__${slug}__${t}`;
  if (full.length <= MAX_TOOL_NAME) return full;
  const hash = createHash("sha1").update(full).digest("hex").slice(0, 6);
  return `${full.slice(0, MAX_TOOL_NAME - 7)}_${hash}`;
}

/**
 * On Windows, .cmd/.bat shims (npx, pnpm, yarn...) cannot be spawned without a shell.
 * Used for configs handed to CLI agents (they spawn with plain child_process). Our own client
 * spawns through cross-spawn (inside the MCP SDK), which already resolves PATHEXT and escapes
 * arguments for cmd.exe correctly, so it gets the original command.
 */
function resolveWindowsCommand(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command, args };
  const ext = path.extname(command).toLowerCase();
  if (ext === ".exe" || ext === ".com") return { command, args };
  const pathext = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase()).filter(Boolean);
  let found: string | null = null;
  const candidates = (base: string) => (ext ? [base] : pathext.map((e) => base + e));
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    found = candidates(command).find((c) => existsSync(c)) ?? null;
  } else {
    const dirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
    outer: for (const d of dirs) {
      for (const c of candidates(path.join(d, command))) {
        if (existsSync(c)) {
          found = c;
          break outer;
        }
      }
    }
  }
  const fext = found ? path.extname(found).toLowerCase() : "";
  if (found && (fext === ".exe" || fext === ".com")) return { command: found, args };
  // .cmd / .bat / unknown → go through cmd (the form Claude Code / Codex document for Windows: cmd /c npx -y pkg)
  return { command: "cmd", args: ["/c", command, ...args] };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<T>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function flattenResult(result: any): ToolResult {
  if (result && "toolResult" in result && !("content" in result)) {
    return { content: typeof result.toolResult === "string" ? result.toolResult : JSON.stringify(result.toolResult, null, 2) };
  }
  const out: string[] = [];
  for (const p of (result?.content ?? []) as any[]) {
    switch (p?.type) {
      case "text":
        out.push(String(p.text ?? ""));
        break;
      case "image":
      case "audio": {
        const bytes = typeof p.data === "string" ? Math.floor((p.data.length * 3) / 4) : 0;
        out.push(`[${p.type}: ${p.mimeType ?? "unknown"}, ~${Math.round(bytes / 1024)} KB – not shown]`);
        break;
      }
      case "resource": {
        const r = p.resource ?? {};
        if (typeof r.text === "string") out.push(`[resource ${r.uri ?? ""}${r.mimeType ? ` (${r.mimeType})` : ""}]\n${r.text}`);
        else out.push(`[binary resource ${r.uri ?? ""}${r.mimeType ? ` (${r.mimeType})` : ""}, ~${Math.round(((r.blob?.length ?? 0) * 3) / 4 / 1024)} KB]`);
        break;
      }
      case "resource_link":
        out.push(`[resource link: ${p.name ?? p.title ?? ""} ${p.uri ?? ""}${p.mimeType ? ` (${p.mimeType})` : ""}]`);
        break;
      default:
        out.push(JSON.stringify(p));
    }
  }
  if (!out.length && result?.structuredContent !== undefined) out.push(JSON.stringify(result.structuredContent, null, 2));
  return { content: out.join("\n\n") || (result?.isError ? "Tool failed (no output)" : "(no output)"), isError: Boolean(result?.isError) };
}

// ───────────────────────── manager ─────────────────────────

export function createMcpManager(ctx: AppContext): McpManager {
  const live = new Map<ID, Live>();
  /** tools currently registered per connector (also when disconnected → reconnect on demand) */
  const registered = new Map<ID, string[]>();
  const queues = new Map<ID, Promise<unknown>>();

  /** serialise connect/disconnect per connector */
  function serial<T>(id: ID, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  const get = (id: ID) => {
    const c = ctx.repos.connectors.get(id);
    if (!c || c.kind !== "mcp") throw new RpcError("not_found", `MCP connector ${id} not found`);
    return c;
  };

  function secretsOf(id: ID): { env: Record<string, string>; headers: Record<string, string> } {
    const raw = ctx.secrets.get(`connector:${id}`);
    if (!raw) return { env: {}, headers: {} };
    try {
      const j = JSON.parse(raw) as { env?: Record<string, string>; headers?: Record<string, string> };
      return { env: j.env ?? {}, headers: j.headers ?? {} };
    } catch {
      return { env: {}, headers: {} };
    }
  }

  /** full config with real secret values */
  function fullConfig(c: Connector): McpConfig {
    const base = normalizeConfig((c.config ?? {}) as Record<string, unknown>);
    const s = secretsOf(c.id);
    if (base.transport === "stdio") base.env = { ...stripMasked(base.env), ...s.env };
    else base.headers = { ...stripMasked(base.headers), ...s.headers };
    return base;
  }

  function stripMasked(r?: Record<string, string>): Record<string, string> {
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(r ?? {})) if (v !== MASK) o[k] = v;
    return o;
  }

  /** store real env/headers in secrets, return the public (masked) config */
  function storeConfig(id: ID, cfg: McpConfig, previous?: { env: Record<string, string>; headers: Record<string, string> }): Record<string, unknown> {
    const prev = previous ?? secretsOf(id);
    const merge = (next: Record<string, string> | undefined, old: Record<string, string>) => {
      const o: Record<string, string> = {};
      for (const [k, v] of Object.entries(next ?? {})) o[k] = v === MASK ? (old[k] ?? "") : v;
      return o;
    };
    const env = cfg.transport === "stdio" ? merge(cfg.env, prev.env) : {};
    const headers = cfg.transport === "http" ? merge(cfg.headers, prev.headers) : {};
    if (Object.keys(env).length || Object.keys(headers).length) ctx.secrets.set(`connector:${id}`, JSON.stringify({ env, headers }));
    else ctx.secrets.delete(`connector:${id}`);
    const mask = (r: Record<string, string>) => Object.fromEntries(Object.keys(r).map((k) => [k, MASK]));
    if (cfg.transport === "stdio") {
      return { transport: "stdio", command: cfg.command, args: cfg.args ?? [], env: mask(env), ...(cfg.cwd ? { cwd: cfg.cwd } : {}) };
    }
    return { transport: "http", url: cfg.url, headers: mask(headers), ...(cfg.httpMode ? { httpMode: cfg.httpMode } : {}) };
  }

  function slugOf(c: Connector): string {
    const all = ctx.repos.connectors
      .list()
      .filter((x) => x.kind === "mcp")
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const base = slugify(c.label);
    let n = 0;
    for (const x of all) {
      if (slugify(x.label) === base) n++;
      if (x.id === c.id) break;
    }
    return n <= 1 ? base : `${base}_${n}`;
  }

  function save(id: ID, patch: Partial<Omit<Connector, "id" | "createdAt">>): Connector {
    const c = ctx.repos.connectors.update(id, patch);
    ctx.bus.emit("connector.updated", c);
    return c;
  }

  function unregisterTools(id: ID) {
    for (const name of registered.get(id) ?? []) ctx.tools.unregister(name);
    registered.delete(id);
  }

  async function closeLive(id: ID) {
    const l = live.get(id);
    if (!l) return;
    l.closing = true;
    live.delete(id);
    await l.client.close().catch(() => {});
  }

  async function openClient(c: Connector, cfg: McpConfig): Promise<{ live: Live; httpMode?: "streamable" | "sse" }> {
    const version = ctx.config?.version ?? "0.1.0";
    const mk = () => new Client({ name: "hipide", version }, { capabilities: {} });

    if (cfg.transport === "stdio") {
      const client = mk();
      const command = cfg.command!;
      const args = cfg.args ?? [];
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
      Object.assign(env, cfg.env ?? {});
      const transport = new StdioClientTransport({ command, args, env, cwd: cfg.cwd && existsSync(cfg.cwd) ? cfg.cwd : undefined, stderr: "pipe" });
      const l: Live = { client, closing: false, toolNames: [], stderrTail: "" };
      transport.stderr?.on("data", (d: Buffer) => {
        l.stderrTail = (l.stderrTail + d.toString("utf8")).slice(-2000);
      });
      try {
        await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, "Connecting to MCP server");
      } catch (e) {
        await client.close().catch(() => {});
        const tail = l.stderrTail.trim().split("\n").slice(-6).join("\n");
        const msg = (e as Error).message;
        const hint = /ENOENT/.test(msg) ? ` – command "${cfg.command}" not found on PATH` : "";
        throw new Error(`${msg}${hint}${tail ? `\n${tail}` : ""}`);
      }
      return { live: l };
    }

    const url = new URL(cfg.url!);
    const requestInit = { headers: cfg.headers ?? {} };
    const tryStreamable = async () => {
      const client = mk();
      try {
        await withTimeout(client.connect(new StreamableHTTPClientTransport(url, { requestInit })), CONNECT_TIMEOUT_MS, "Connecting to MCP server");
      } catch (e) {
        await client.close().catch(() => {});
        throw e;
      }
      return client;
    };
    const trySse = async () => {
      const client = mk();
      try {
        await withTimeout(client.connect(new SSEClientTransport(url, { requestInit })), CONNECT_TIMEOUT_MS, "Connecting to MCP server (SSE)");
      } catch (e) {
        await client.close().catch(() => {});
        throw e;
      }
      return client;
    };
    if (cfg.httpMode === "sse") {
      try {
        return { live: { client: await trySse(), closing: false, toolNames: [], stderrTail: "" }, httpMode: "sse" };
      } catch {
        /* fall through to streamable */
      }
    }
    try {
      return { live: { client: await tryStreamable(), closing: false, toolNames: [], stderrTail: "" }, httpMode: "streamable" };
    } catch (e1) {
      if (/\b(401|403)\b|unauthori[sz]ed|forbidden/i.test((e1 as Error).message)) {
        throw new Error(`Server rejected the request (auth required?): ${(e1 as Error).message}`);
      }
      try {
        return { live: { client: await trySse(), closing: false, toolNames: [], stderrTail: "" }, httpMode: "sse" };
      } catch (e2) {
        throw new Error(`Streamable HTTP failed: ${(e1 as Error).message}; SSE fallback failed: ${(e2 as Error).message}`);
      }
    }
  }

  async function listAllTools(client: Client) {
    const tools: any[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = await withTimeout(client.listTools(cursor ? { cursor } : undefined), CONNECT_TIMEOUT_MS, "Listing MCP tools");
      tools.push(...(r.tools ?? []));
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /** ensure a live client (reconnects lazily after an unexpected close) */
  async function ensureLive(id: ID): Promise<Live> {
    const l = live.get(id);
    if (l) return l;
    const c = await doConnect(id);
    const l2 = live.get(id);
    if (!l2) throw new Error(c.statusMessage || `MCP server "${c.label}" is not connected`);
    return l2;
  }

  function makeTool(c: Connector, slug: string, t: any): Tool {
    const name = toolName(slug, String(t.name));
    const schema = t.inputSchema && typeof t.inputSchema === "object" ? { ...t.inputSchema, type: "object" } : { type: "object", properties: {} };
    const desc = String(t.description ?? t.title ?? t.annotations?.title ?? t.name).trim();
    const id = c.id;
    const label = c.label;
    const original = String(t.name);
    return {
      name,
      description: `[MCP: ${label}] ${desc}`.slice(0, 4000),
      inputSchema: schema,
      readOnly: t.annotations?.readOnlyHint === true,
      category: "mcp",
      summarize: (input: unknown) => {
        const s = JSON.stringify(input ?? {});
        return `${label} › ${original}${s && s !== "{}" ? ` ${s.length > 120 ? s.slice(0, 117) + "…" : s}` : ""}`;
      },
      async execute(input: any, tctx): Promise<ToolResult> {
        try {
          const l = await ensureLive(id);
          const result = await l.client.callTool({ name: original, arguments: input && typeof input === "object" ? input : {} }, undefined, {
            signal: tctx.signal,
            timeout: CALL_TIMEOUT_MS,
            resetTimeoutOnProgress: true,
            onprogress: (p) => {
              if (tctx.onOutput && p.message) tctx.onOutput(`${p.message}\n`);
            },
          });
          return flattenResult(result);
        } catch (e) {
          if (tctx.signal.aborted) return { content: "Cancelled", isError: true };
          return { content: `MCP tool ${label}/${original} failed: ${(e as Error).message}`, isError: true };
        }
      },
    };
  }

  async function doConnect(id: ID): Promise<Connector> {
    let c = get(id);
    await closeLive(id);
    if (!c.enabled) {
      unregisterTools(id);
      return save(id, { status: "disconnected", statusMessage: "Disabled", tools: c.tools ?? [] });
    }
    let cfg: McpConfig;
    try {
      cfg = fullConfig(c);
    } catch (e) {
      unregisterTools(id);
      return save(id, { status: "error", statusMessage: (e as Error).message, tools: [] });
    }
    try {
      const { live: l, httpMode } = await openClient(c, cfg);
      let tools: any[];
      try {
        tools = await listAllTools(l.client);
      } catch (e) {
        // servers without the tools capability → zero tools, still connected
        if (/method not found|-32601/i.test((e as Error).message)) tools = [];
        else {
          await l.client.close().catch(() => {});
          throw e;
        }
      }
      l.client.onclose = () => {
        if (l.closing) return;
        live.delete(id);
        try {
          const cur = ctx.repos.connectors.get(id);
          if (cur && cur.enabled) save(id, { status: "error", statusMessage: `Connection closed${l.stderrTail ? `: ${l.stderrTail.trim().split("\n").slice(-3).join(" ")}` : ""} – will reconnect on next tool call` });
        } catch {
          /* ignore */
        }
      };
      live.set(id, l);
      c = get(id); // may have been renamed meanwhile
      const slug = slugOf(c);
      unregisterTools(id);
      const names: string[] = [];
      const seen = new Set<string>();
      for (const t of tools) {
        const tool = makeTool(c, slug, t);
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        ctx.tools.register(tool);
        names.push(tool.name);
      }
      l.toolNames = names;
      registered.set(id, names);
      const sv = l.client.getServerVersion();
      const patch: Partial<Connector> = {
        status: "connected",
        statusMessage: `${sv?.name ?? "server"}${sv?.version ? ` ${sv.version}` : ""} · ${names.length} tool${names.length === 1 ? "" : "s"}`,
        tools: names,
      };
      if (cfg.transport === "http" && httpMode && (c.config as McpConfig | undefined)?.httpMode !== httpMode) {
        patch.config = { ...(c.config ?? {}), httpMode };
      }
      ctx.log.info(`mcp: connected "${c.label}" (${names.length} tools)`);
      return save(id, patch);
    } catch (e) {
      unregisterTools(id);
      const msg = (e as Error).message || String(e);
      ctx.log.warn(`mcp: "${c.label}" failed: ${msg.split("\n")[0]}`);
      return save(id, { status: "error", statusMessage: msg.slice(0, 1000), tools: [] });
    }
  }

  const killAll = () => {
    for (const l of live.values()) {
      l.closing = true;
      void l.client.close().catch(() => {});
    }
  };
  process.once("exit", killAll);

  return {
    async add(label, rawConfig) {
      const name = (label ?? "").trim();
      if (!name) throw new RpcError("bad_request", "MCP server name is required");
      const cfg = normalizeConfig(rawConfig);
      const c = ctx.repos.connectors.create({ kind: "mcp", label: name, status: "unknown", statusMessage: "Connecting…", enabled: true, config: {}, tools: [] });
      try {
        const pub = storeConfig(c.id, cfg, { env: {}, headers: {} });
        ctx.bus.emit("connector.updated", ctx.repos.connectors.update(c.id, { config: pub }));
      } catch (e) {
        ctx.repos.connectors.remove(c.id);
        throw e;
      }
      return serial(c.id, () => doConnect(c.id));
    },

    connect(id) {
      get(id);
      return serial(id, () => doConnect(id));
    },

    disconnect(id, opts) {
      return serial(id, async () => {
        await closeLive(id);
        unregisterTools(id);
        if (ctx.repos.connectors.get(id)) save(id, { status: opts?.status ?? "disconnected", statusMessage: opts?.statusMessage });
      });
    },

    async update(id, patch) {
      const c = get(id);
      const p: Partial<Connector> = {};
      if (patch.label !== undefined) {
        const l = patch.label.trim();
        if (!l) throw new RpcError("bad_request", "Name cannot be empty");
        p.label = l;
      }
      if (patch.enabled !== undefined) p.enabled = patch.enabled;
      if (patch.config !== undefined) {
        const merged = { ...(c.config ?? {}), ...patch.config };
        const cfg = normalizeConfig(merged);
        p.config = storeConfig(id, cfg);
      }
      const updated = save(id, p);
      const needsReconnect = patch.config !== undefined || (patch.label !== undefined && patch.label.trim() !== c.label) || (patch.enabled !== undefined && patch.enabled !== c.enabled);
      if (!needsReconnect) return updated;
      if (!updated.enabled) {
        await serial(id, async () => {
          await closeLive(id);
          unregisterTools(id);
        });
        return save(id, { status: "disconnected", statusMessage: "Disabled" });
      }
      return serial(id, () => doConnect(id));
    },

    async remove(id) {
      await serial(id, async () => {
        await closeLive(id);
        unregisterTools(id);
      });
      queues.delete(id);
    },

    async refreshAll() {
      const list = ctx.repos.connectors.list().filter((c) => c.kind === "mcp");
      await Promise.allSettled(
        list.map((c) =>
          c.enabled
            ? withTimeout(serial(c.id, () => doConnect(c.id)), CONNECT_TIMEOUT_MS * 2 + 5000, `MCP "${c.label}"`).catch((e) => {
                ctx.log.warn(`mcp: refresh "${c.label}" failed`, (e as Error).message);
              })
            : Promise.resolve().then(() => {
                if (c.status !== "disconnected" || c.statusMessage !== "Disabled") save(c.id, { status: "disconnected", statusMessage: "Disabled" });
              }),
        ),
      );
    },

    serverConfigs() {
      const out: Array<{ name: string; config: Record<string, unknown> }> = [];
      for (const c of ctx.repos.connectors.list()) {
        if (c.kind !== "mcp" || !c.enabled) continue;
        let cfg: McpConfig;
        try {
          cfg = fullConfig(c);
        } catch {
          continue;
        }
        const name = slugOf(c);
        if (cfg.transport === "stdio") {
          const { command, args } = resolveWindowsCommand(cfg.command!, cfg.args ?? []);
          const config: Record<string, unknown> = { type: "stdio", command, args, env: cfg.env ?? {} };
          if (cfg.cwd) config.cwd = cfg.cwd;
          out.push({ name, config });
        } else {
          out.push({ name, config: { type: cfg.httpMode === "sse" ? "sse" : "http", url: cfg.url, headers: cfg.headers ?? {} } });
        }
      }
      return out;
    },

    async shutdown() {
      process.removeListener("exit", killAll);
      await Promise.allSettled([...live.keys()].map((id) => closeLive(id)));
    },
  };
}
