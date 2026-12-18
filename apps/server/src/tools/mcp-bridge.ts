/**
 * Host-tools MCP bridge.
 *
 * CLI agents (Claude Code, Codex CLI, Gemini CLI) execute their own tools, but they also need
 * HipIDE host tools (delegate_task, message_agent, read_link, gdrive_read, ...). For every run the
 * orchestrator calls `ctx.mcpBridge.open(scope)` which returns a token-scoped Streamable HTTP MCP
 * URL (`<publicUrl>/mcp/<token>`); the provider registers it as the `hipide` MCP server.
 *
 * Design:
 *  - Stateless Streamable HTTP: a fresh MCP `Server` + transport is created per POST, so any number
 *    of concurrent runs / requests are independent. Scope lives in the token map.
 *  - GET / DELETE answer 405 (allowed by the spec for servers without a standalone SSE stream /
 *    sessions); the SDK clients handle that gracefully.
 *  - Only loopback callers are accepted. Unknown or closed tokens → 404.
 *  - Non read-only tools go through the agent's permission mode + approval flow.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ID } from "@hipide/shared";
import type { AppContext, McpBridge } from "../core/context.ts";
import type { Tool, ToolContext } from "./types.ts";

export { registerWebTools } from "./web/index.ts";

export interface BridgeScope {
  threadId: ID;
  runId: ID;
  agentId: ID;
  projectId: ID;
  toolNames: string[];
}

interface OpenScope {
  scope: BridgeScope;
  abort: AbortController;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);

function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  if (LOOPBACK.has(addr)) return true;
  // whole 127.0.0.0/8 block (also IPv4-mapped)
  return /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(addr);
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}

/** Decide whether a non read-only tool may run for this agent (mirrors the engine policy). */
async function authorize(ctx: AppContext, scope: BridgeScope, tool: Tool, input: unknown, callId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (tool.readOnly) return { ok: true };
  const agent = ctx.repos.agents.get(scope.agentId);
  const mode = agent?.permissionMode ?? "ask";
  // Coordination between agents is never a workspace side effect – always allowed.
  if (tool.category === "orchestration") return { ok: true };
  if (mode === "read-only") {
    return { ok: false, reason: `Agent "${agent?.name ?? scope.agentId}" is in read-only mode; tool "${tool.name}" is not allowed.` };
  }
  if (mode === "full-auto") return { ok: true };
  if (mode === "auto-edit" && tool.category === "fs") return { ok: true };
  try {
    if (ctx.repos.approvalRules.isAllowed(scope.agentId, tool.name)) return { ok: true };
  } catch {
    /* fall through to asking */
  }
  let summary = tool.name;
  try {
    summary = tool.summarize?.(input) ?? `${tool.name} ${JSON.stringify(input).slice(0, 300)}`;
  } catch {
    /* keep default */
  }
  const decision = await ctx.orchestrator.requestApproval({
    threadId: scope.threadId,
    runId: scope.runId,
    agentId: scope.agentId,
    callId,
    tool: tool.name,
    input,
    summary,
  });
  return decision === "allow" ? { ok: true } : { ok: false, reason: `User denied "${tool.name}".` };
}

function toolsFor(ctx: AppContext, scope: BridgeScope): Tool[] {
  if (scope.toolNames.includes("*")) return ctx.tools.list();
  const out: Tool[] = [];
  for (const name of new Set(scope.toolNames)) {
    const t = ctx.tools.get(name);
    if (t) out.push(t);
  }
  return out;
}

function allowedTool(ctx: AppContext, scope: BridgeScope, name: string): Tool | undefined {
  if (!scope.toolNames.includes("*") && !scope.toolNames.includes(name)) return undefined;
  return ctx.tools.get(name);
}

function normalizeSchema(schema: Record<string, unknown> | undefined): { type: "object"; [k: string]: unknown } {
  const s = { ...(schema ?? {}) } as Record<string, unknown>;
  s.type = "object";
  if (!s.properties || typeof s.properties !== "object") s.properties = {};
  return s as { type: "object"; [k: string]: unknown };
}

function buildServer(ctx: AppContext, entry: OpenScope, requestSignal: AbortSignal): Server {
  const { scope } = entry;
  const server = new Server(
    { name: "hipide", version: ctx.config.version || "0.0.0" },
    {
      capabilities: { tools: { listChanged: false } },
      instructions:
        "HipIDE host tools. Use them to coordinate with teammates (delegate_task, message_agent, list_agents, list_tasks, update_task, report_to_user) and to read links / web pages / Google Drive files with the user's connected accounts.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolsFor(ctx, scope).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: normalizeSchema(t.inputSchema),
      annotations: {
        title: t.name,
        readOnlyHint: t.readOnly,
        ...(t.readOnly ? {} : { destructiveHint: t.category === "fs" || t.category === "shell" || t.category === "git" }),
        openWorldHint: t.category === "web" || t.category === "connector" || t.category === "mcp",
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const input = (req.params.arguments ?? {}) as Record<string, unknown>;
    const tool = allowedTool(ctx, scope, name);
    if (!tool) {
      return { content: [{ type: "text" as const, text: `Unknown or not permitted tool: ${name}` }], isError: true };
    }
    const callId = `mcp_${randomUUID()}`;
    const signal = AbortSignal.any([entry.abort.signal, requestSignal]);
    try {
      const auth = await authorize(ctx, scope, tool, input, callId);
      if (!auth.ok) return { content: [{ type: "text" as const, text: auth.reason }], isError: true };
      if (signal.aborted) return { content: [{ type: "text" as const, text: "Cancelled: the run has ended." }], isError: true };

      const tctx: ToolContext = {
        app: ctx,
        projectId: scope.projectId,
        projectRoot: ctx.workspace.rootOf(scope.projectId),
        threadId: scope.threadId,
        agentId: scope.agentId,
        runId: scope.runId,
        callId,
        signal,
      };
      const result = await tool.execute(input, tctx);
      const text = typeof result?.content === "string" ? result.content : JSON.stringify(result?.content ?? "");
      return { content: [{ type: "text" as const, text: text || "(no output)" }], isError: !!result?.isError };
    } catch (e) {
      ctx.log.warn(`[mcp-bridge] tool ${name} failed: ${errorMessage(e)}`);
      return { content: [{ type: "text" as const, text: `Error: ${errorMessage(e)}` }], isError: true };
    }
  });

  return server;
}

export function createMcpBridge(ctx: AppContext): McpBridge {
  const scopes = new Map<string, OpenScope>();

  const reject = (reply: FastifyReply, status: number, message: string) =>
    reply
      .code(status)
      .header("content-type", "application/json")
      .send({ jsonrpc: "2.0", error: { code: status === 404 ? -32001 : -32000, message }, id: null });

  const guard = (request: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply): OpenScope | null => {
    if (!isLoopback(request.socket?.remoteAddress ?? request.ip)) {
      void reject(reply, 403, "Forbidden: the HipIDE MCP bridge only accepts loopback connections.");
      return null;
    }
    const entry = scopes.get(request.params.token);
    if (!entry || entry.abort.signal.aborted) {
      void reject(reply, 404, "Unknown or closed MCP session token.");
      return null;
    }
    return entry;
  };

  ctx.http.post<{ Params: { token: string } }>("/mcp/:token", async (request, reply) => {
    const entry = guard(request, reply);
    if (!entry) return reply;

    const reqAbort = new AbortController();
    const server = buildServer(ctx, entry, reqAbort.signal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

    reply.hijack();
    const raw = reply.raw;
    raw.on("close", () => {
      // client went away (or response completed): abort in-flight tool work, free resources
      if (!raw.writableFinished) reqAbort.abort();
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, raw, request.body);
    } catch (e) {
      ctx.log.error(`[mcp-bridge] request failed: ${errorMessage(e)}`);
      if (!raw.headersSent) {
        raw.writeHead(500, { "content-type": "application/json" });
        raw.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null }));
      } else if (!raw.writableEnded) {
        raw.end();
      }
    }
    return reply;
  });

  const methodNotAllowed = async (request: FastifyRequest<{ Params: { token: string } }>, reply: FastifyReply) => {
    if (!guard(request, reply)) return reply;
    return reply
      .code(405)
      .header("allow", "POST")
      .header("content-type", "application/json")
      .send({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)." }, id: null });
  };
  ctx.http.get<{ Params: { token: string } }>("/mcp/:token", methodNotAllowed);
  ctx.http.delete<{ Params: { token: string } }>("/mcp/:token", methodNotAllowed);

  return {
    open(scope) {
      const token = randomBytes(24).toString("base64url");
      const entry: OpenScope = { scope: { ...scope, toolNames: [...scope.toolNames] }, abort: new AbortController() };
      scopes.set(token, entry);
      const base = ctx.config.publicUrl.replace(/\/+$/, "");
      return {
        url: `${base}/mcp/${token}`,
        token,
        close() {
          const e = scopes.get(token);
          if (!e) return;
          scopes.delete(token);
          e.abort.abort(new Error("MCP bridge scope closed"));
        },
      };
    },
  };
}
