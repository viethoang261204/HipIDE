/**
 * AppContext: the service container every server module receives.
 * FROZEN during the parallel build. Each module implements ONE of these interfaces.
 */
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import type {
  EventName,
  RpcEvents,
  RpcMethod,
  RpcParams,
  RpcResult,
  ResolvedLink,
  Connector,
  ID,
} from "@hipide/shared";
import type { Repos } from "../db/types.ts";
import type { ProviderRegistry } from "../providers/types.ts";
import type { ToolRegistry } from "../tools/types.ts";

export interface AppConfig {
  port: number;
  host: string;
  /** where sqlite db, secrets, attachments live. default ~/.hipide */
  dataDir: string;
  /** built web UI (apps/web/dist) served at / when present */
  webDistDir: string | null;
  /** http://127.0.0.1:4317 – used for OAuth redirect + MCP bridge URLs */
  publicUrl: string;
  version: string;
}

export interface Logger {
  info(msg: string, ...rest: unknown[]): void;
  warn(msg: string, ...rest: unknown[]): void;
  error(msg: string, ...rest: unknown[]): void;
  debug(msg: string, ...rest: unknown[]): void;
}

export interface EventBus {
  /** broadcast to all connected websocket clients + in-process listeners */
  emit<E extends EventName>(event: E, data: RpcEvents[E]): void;
  on<E extends EventName>(event: E, fn: (data: RpcEvents[E]) => void): () => void;
}

export interface RpcClientInfo {
  clientId: string;
}

export type RpcHandler<M extends RpcMethod> = (params: RpcParams<M>, client: RpcClientInfo) => Promise<RpcResult<M>> | RpcResult<M>;

export interface RpcRouter {
  register<M extends RpcMethod>(method: M, handler: RpcHandler<M>): void;
  /** call a method in-process (used by tests / other modules) */
  call<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>>;
}

/** Throw this from handlers to send a typed error to the client. */
export class RpcError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** Encrypted-at-rest secret store (AES-256-GCM, key in dataDir/master.key). */
export interface SecretStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/** Connectors service (google drive / github / mcp / web). Implemented in src/connectors. */
export interface ConnectorService {
  /** Fetch a link with whichever connected account has access. Throws RpcError('no_access', ...) if none. */
  resolveLink(url: string, opts?: { preferConnectorId?: ID; maxChars?: number }): Promise<ResolvedLink>;
  list(): Connector[];
  /** MCP tools from enabled MCP connectors, already adapted to HipIDE tools (registered in ctx.tools under "mcp__<server>__<tool>"). */
  refreshMcpTools(): Promise<void>;
  /** For CLI providers that speak MCP natively: stdio/http configs of enabled MCP connectors. */
  mcpServerConfigs(): Array<{ name: string; config: Record<string, unknown> }>;
}

/** Workspace service (files, git, terminals). Implemented in src/workspace. */
export interface WorkspaceService {
  /** absolute root path of a project; throws if unknown */
  rootOf(projectId: ID): string;
  /** resolve a relative path safely inside the project root (throws on escape) */
  resolve(projectId: ID, relPath: string): string;
  readText(projectId: ID, relPath: string): Promise<string>;
  writeText(projectId: ID, relPath: string, content: string): Promise<void>;
  /** unified diff of working tree (or of one path) vs HEAD; "" when not a repo */
  diff(projectId: ID, relPath?: string): Promise<string>;
  /** run a shell command in the project, collecting output (used by the bash tool) */
  exec(projectId: ID, command: string, opts?: { timeoutMs?: number; signal?: AbortSignal; onData?: (chunk: string) => void; cwd?: string }): Promise<{ exitCode: number | null; output: string; timedOut: boolean }>;
}

/** Orchestrator (multi-agent runtime). Implemented in src/orchestrator. */
export interface Orchestrator {
  /** handle a user message in a thread (persist + schedule agent runs) */
  sendUserMessage(input: RpcParams<"chat.send">): Promise<{ messageId: ID }>;
  stop(threadId: ID, runId?: ID): Promise<void>;
  /** called by tool runtime / providers when an action needs user approval */
  requestApproval(req: { threadId: ID; runId: ID; agentId: ID; callId: string; tool: string; input: unknown; summary: string }): Promise<"allow" | "deny">;
  /** host-side orchestration actions, also exposed as tools (delegate_task, message_agent, ...) */
  delegateTask(input: { threadId: ID; fromAgentId: ID; toAgentId: ID; title: string; description: string; dependsOn?: ID[]; parentTaskId?: ID | null }): Promise<{ taskId: ID }>;
  messageAgent(input: { threadId: ID; fromAgentId: ID; toAgentId: ID | null; text: string; visibility?: "public" | "internal" }): Promise<{ messageId: ID }>;
}

/** Host-tools MCP bridge so CLI agents (Claude Code, Codex, Gemini CLI) can call HipIDE tools. Implemented in src/tools/mcp-bridge.ts */
export interface McpBridge {
  /** create a token-scoped URL exposing the given tools for a run; revoke when the run ends */
  open(scope: { threadId: ID; runId: ID; agentId: ID; projectId: ID; toolNames: string[] }): { url: string; token: string; close(): void };
}

export interface AppContext {
  config: AppConfig;
  log: Logger;
  db: DatabaseSync;
  bus: EventBus;
  rpc: RpcRouter;
  http: FastifyInstance;
  secrets: SecretStore;
  repos: Repos;
  providers: ProviderRegistry;
  tools: ToolRegistry;
  connectors: ConnectorService;
  workspace: WorkspaceService;
  orchestrator: Orchestrator;
  mcpBridge: McpBridge;
}
