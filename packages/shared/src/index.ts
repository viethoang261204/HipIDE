/**
 * HipIDE shared contracts. Used by server, web, desktop and vscode.
 * FROZEN during the parallel build: do not edit from a feature agent.
 * If you need something extra, define it locally in your module and report it.
 */

export type ID = string;
export type Millis = number;

// ───────────────────────── Providers / accounts ─────────────────────────

/**
 * api-key providers: you paste a key (and optionally a base URL of a 3rd-party relay).
 * account providers: wrap an official CLI that is logged in with your own subscription
 *   (claude-code = Claude Pro/Max via Claude Code / Agent SDK, codex-cli = ChatGPT via Codex,
 *    gemini-cli = Google account via Gemini CLI).
 */
export type ProviderKind =
  | "anthropic-api"
  | "openai-compat"
  | "gemini-api"
  | "claude-code"
  | "codex-cli"
  | "gemini-cli";

export type AuthMode = "api-key" | "account";

export interface ModelInfo {
  id: string;
  label: string;
  contextWindow?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
}

export type ConnStatus = "connected" | "disconnected" | "error" | "unknown";

export interface ProviderAccount {
  id: ID;
  kind: ProviderKind;
  label: string;
  authMode: AuthMode;
  /** For api-key providers using a third-party relay (OpenRouter, proxy, etc.) */
  baseUrl?: string;
  /** True when an API key / token is stored (never sent to the client). */
  hasSecret: boolean;
  /** Account email if known (account providers). */
  email?: string;
  /** Extra settings, e.g. CLI binary path, CLAUDE_CONFIG_DIR / CODEX_HOME for multiple accounts, org id, headers. */
  options?: Record<string, string>;
  status: ConnStatus;
  statusMessage?: string;
  models: ModelInfo[];
  defaultModel?: string;
  createdAt: Millis;
}

export interface ProviderKindInfo {
  kind: ProviderKind;
  displayName: string;
  authModes: AuthMode[];
  description: string;
  /** Whether the provider runs its own tool loop (CLI agents) instead of HipIDE executing tools. */
  selfExecutesTools: boolean;
  supportsLogin: boolean;
}

export interface LoginFlow {
  loginId: ID;
  kind: ProviderKind;
  status: "pending" | "success" | "error";
  /** URL the user should open, if any */
  url?: string;
  /** Device / user code to paste, if any */
  code?: string;
  instructions: string;
  message?: string;
  accountId?: ID;
}

// ───────────────────────── Agents ─────────────────────────

export type AgentRole =
  | "orchestrator"
  | "planner"
  | "coder"
  | "reviewer"
  | "tester"
  | "researcher"
  | "designer"
  | "custom";

export type PermissionMode = "read-only" | "ask" | "auto-edit" | "full-auto";

export interface AgentProfile {
  id: ID;
  name: string;
  /** emoji, 1-2 letters, or "ai:<vendor or model>" for that vendor's logo */
  avatar: string;
  /** hex colour for the avatar chip */
  color: string;
  role: AgentRole;
  description: string;
  systemPrompt: string;
  accountId: ID | null;
  model: string | null;
  /** Tool names this agent may use; ["*"] = all. */
  tools: string[];
  permissionMode: PermissionMode;
  enabled: boolean;
  createdAt: Millis;
  updatedAt: Millis;
}

// ───────────────────────── Projects / threads / messages ─────────────────────────

export interface Project {
  id: ID;
  name: string;
  rootPath: string;
  createdAt: Millis;
}

export type ThreadMode = "solo" | "team";
export type ThreadStatus = "idle" | "running" | "waiting-approval" | "error";

export interface Thread {
  id: ID;
  projectId: ID;
  title: string;
  /** solo = one agent answers; team = group chat, every participant answers and they share out work themselves */
  mode: ThreadMode;
  participantAgentIds: ID[];
  leadAgentId: ID | null;
  status: ThreadStatus;
  archived: boolean;
  pinned: boolean;
  createdAt: Millis;
  updatedAt: Millis;
}

export type ToolCallStatus = "pending" | "awaiting-approval" | "running" | "done" | "error" | "denied";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "tool_call";
      callId: string;
      tool: string;
      input: unknown;
      status: ToolCallStatus;
      output?: string;
      isError?: boolean;
    }
  | { type: "attachment"; attachmentId: ID; name: string; mime: string; size: number }
  | { type: "link"; url: string; title?: string; via?: string; preview?: string; error?: string }
  | { type: "diff"; path: string; patch: string; added?: number; removed?: number }
  | { type: "task_ref"; taskId: ID }
  | { type: "image"; url: string; alt?: string };

export type MessageRole = "user" | "agent" | "system";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

export interface Message {
  id: ID;
  threadId: ID;
  role: MessageRole;
  /** author agent (role=agent) */
  agentId: ID | null;
  /** agent-to-agent direct message target; null = to the thread / user */
  toAgentId: ID | null;
  /** public = shown normally; internal = agent↔agent chatter (UI shows collapsed) */
  visibility: "public" | "internal";
  parts: ContentPart[];
  streaming: boolean;
  runId: ID | null;
  replyToId: ID | null;
  usage?: Usage;
  createdAt: Millis;
}

// ───────────────────────── Orchestration ─────────────────────────

export type TaskStatus = "todo" | "in_progress" | "blocked" | "review" | "done" | "failed" | "cancelled";

export interface Task {
  id: ID;
  threadId: ID;
  parentTaskId: ID | null;
  title: string;
  description: string;
  assigneeAgentId: ID | null;
  /** null = created by the user */
  createdByAgentId: ID | null;
  status: TaskStatus;
  dependsOn: ID[];
  result?: string;
  order: number;
  createdAt: Millis;
  updatedAt: Millis;
}

export type RunStatus = "queued" | "running" | "waiting-approval" | "done" | "error" | "cancelled";

export interface AgentRun {
  id: ID;
  threadId: ID;
  agentId: ID;
  taskId: ID | null;
  status: RunStatus;
  /** short live status line, e.g. "editing src/app.ts" */
  activity?: string;
  error?: string;
  usage?: Usage;
  startedAt: Millis;
  endedAt?: Millis;
}

export interface ApprovalRequest {
  id: ID;
  threadId: ID;
  runId: ID;
  agentId: ID;
  callId: string;
  tool: string;
  input: unknown;
  /** human readable one-liner */
  summary: string;
  createdAt: Millis;
}

export type ApprovalDecision = "allow" | "deny" | "allow-always";

// ───────────────────────── Connectors ─────────────────────────

export type ConnectorKind = "google" | "github" | "mcp" | "web";

export interface Connector {
  id: ID;
  kind: ConnectorKind;
  label: string;
  /** google/github account identity */
  email?: string;
  status: ConnStatus;
  statusMessage?: string;
  scopes?: string[];
  /** mcp: {transport:"stdio"|"http", command, args, url, env...} */
  config?: Record<string, unknown>;
  /** mcp: discovered tool names */
  tools?: string[];
  enabled: boolean;
  createdAt: Millis;
}

export interface ResolvedLink {
  url: string;
  title: string;
  mime: string;
  /** markdown / plain text body */
  content: string;
  truncated: boolean;
  via: { connectorId?: ID; email?: string; method: "google" | "github" | "web" | "mcp" };
}

export interface Attachment {
  id: ID;
  name: string;
  mime: string;
  size: number;
  createdAt: Millis;
}

// ───────────────────────── Workspace ─────────────────────────

export interface FileNode {
  path: string; // relative to project root, posix separators
  name: string;
  type: "file" | "dir";
  size?: number;
  children?: FileNode[];
}

export interface FileContent {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  mtime: Millis;
  language?: string;
}

export interface SearchHit {
  path: string;
  line: number;
  col: number;
  preview: string;
}

export interface GitFileStatus {
  path: string;
  index: string;
  workingDir: string;
}

export interface GitStatus {
  isRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
}

export interface GitCommit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface Settings {
  theme: "dark" | "light" | "system";
  defaultAgentId: ID | null;
  defaultLeadAgentId: ID | null;
  maxParallelRuns: number;
  locale: "vi" | "en";
  [key: string]: unknown;
}

// ───────────────────────── RPC protocol (WebSocket at /ws) ─────────────────────────

export interface RpcRequest {
  id: number;
  method: RpcMethod;
  params: unknown;
}
export interface RpcResponse {
  id: number;
  result?: unknown;
  error?: { code: string; message: string };
}
export interface RpcEventFrame {
  event: EventName;
  data: unknown;
}

/** Every RPC method: params and result types. The server registers a handler per method. */
export interface RpcMethods {
  // system (core)
  "system.info": { params: {}; result: { version: string; dataDir: string; platform: string; cwd: string } };
  "settings.get": { params: {}; result: Settings };
  "settings.update": { params: Partial<Settings>; result: Settings };

  // projects / threads (db module)
  "projects.list": { params: {}; result: Project[] };
  "projects.create": { params: { name?: string; rootPath: string }; result: Project };
  "projects.remove": { params: { id: ID }; result: { ok: true } };
  "threads.list": { params: { projectId?: ID; includeArchived?: boolean }; result: Thread[] };
  "threads.get": { params: { id: ID }; result: { thread: Thread; messages: Message[]; tasks: Task[]; runs: AgentRun[] } };
  "threads.create": {
    params: { projectId: ID; title?: string; mode?: ThreadMode; participantAgentIds?: ID[]; leadAgentId?: ID | null };
    result: Thread;
  };
  "threads.update": { params: { id: ID; patch: Partial<Pick<Thread, "title" | "mode" | "participantAgentIds" | "leadAgentId" | "archived" | "pinned">> }; result: Thread };
  "threads.remove": { params: { id: ID }; result: { ok: true } };
  "messages.list": { params: { threadId: ID; before?: Millis; limit?: number }; result: Message[] };

  // agents (db module)
  "agents.list": { params: {}; result: AgentProfile[] };
  "agents.create": { params: Partial<Omit<AgentProfile, "id" | "createdAt" | "updatedAt">> & { name: string }; result: AgentProfile };
  "agents.update": { params: { id: ID; patch: Partial<Omit<AgentProfile, "id" | "createdAt" | "updatedAt">> }; result: AgentProfile };
  "agents.remove": { params: { id: ID }; result: { ok: true } };
  "agents.templates": { params: {}; result: Array<Omit<AgentProfile, "id" | "createdAt" | "updatedAt" | "accountId" | "model">> };

  // chat + orchestration (orchestrator module)
  "chat.send": {
    params: { threadId: ID; text: string; attachmentIds?: ID[]; mentionAgentIds?: ID[]; links?: string[] };
    result: { messageId: ID };
  };
  "chat.stop": { params: { threadId: ID; runId?: ID }; result: { ok: true } };
  "chat.approve": { params: { approvalId: ID; decision: ApprovalDecision }; result: { ok: true } };
  "chat.approvals": { params: { threadId?: ID }; result: ApprovalRequest[] };
  "tasks.list": { params: { threadId: ID }; result: Task[] };
  "tasks.create": { params: { threadId: ID; title: string; description?: string; assigneeAgentId?: ID | null; dependsOn?: ID[] }; result: Task };
  "tasks.update": { params: { id: ID; patch: Partial<Pick<Task, "title" | "description" | "assigneeAgentId" | "status" | "dependsOn" | "order">> }; result: Task };
  "runs.list": { params: { threadId?: ID; activeOnly?: boolean }; result: AgentRun[] };

  // providers / accounts (providers module)
  "providers.kinds": { params: {}; result: ProviderKindInfo[] };
  "accounts.list": { params: {}; result: ProviderAccount[] };
  "accounts.create": {
    params: { kind: ProviderKind; label: string; authMode: AuthMode; apiKey?: string; baseUrl?: string; options?: Record<string, string>; defaultModel?: string };
    result: ProviderAccount;
  };
  "accounts.update": {
    params: { id: ID; patch: { label?: string; apiKey?: string; baseUrl?: string; options?: Record<string, string>; defaultModel?: string } };
    result: ProviderAccount;
  };
  "accounts.remove": { params: { id: ID }; result: { ok: true } };
  "accounts.test": { params: { id: ID }; result: ProviderAccount };
  "accounts.refreshModels": { params: { id: ID }; result: ProviderAccount };
  "accounts.login.start": { params: { kind: ProviderKind; label?: string; options?: Record<string, string> }; result: LoginFlow };
  "accounts.login.status": { params: { loginId: ID }; result: LoginFlow };
  "accounts.login.submit": { params: { loginId: ID; code: string }; result: LoginFlow };

  // connectors (connectors module)
  "connectors.list": { params: {}; result: Connector[] };
  "connectors.remove": { params: { id: ID }; result: { ok: true } };
  "connectors.update": { params: { id: ID; patch: { label?: string; enabled?: boolean; config?: Record<string, unknown> } }; result: Connector };
  "connectors.google.start": { params: {}; result: { url: string } };
  "connectors.google.config": { params: { clientId?: string; clientSecret?: string }; result: { configured: boolean; redirectUri: string } };
  "connectors.github.add": { params: { token: string; label?: string }; result: Connector };
  "connectors.mcp.add": { params: { label: string; config: Record<string, unknown> }; result: Connector };
  "connectors.mcp.test": { params: { id: ID }; result: Connector };
  "links.resolve": { params: { url: string; preferConnectorId?: ID }; result: ResolvedLink };

  // workspace (workspace module)
  "fs.tree": { params: { projectId: ID; path?: string; depth?: number }; result: FileNode[] };
  "fs.read": { params: { projectId: ID; path: string }; result: FileContent };
  "fs.write": { params: { projectId: ID; path: string; content: string }; result: { ok: true; mtime: Millis } };
  "fs.create": { params: { projectId: ID; path: string; type: "file" | "dir" }; result: { ok: true } };
  "fs.rename": { params: { projectId: ID; from: string; to: string }; result: { ok: true } };
  "fs.delete": { params: { projectId: ID; path: string }; result: { ok: true } };
  "fs.search": { params: { projectId: ID; query: string; regex?: boolean; glob?: string; limit?: number }; result: SearchHit[] };
  "fs.findFiles": { params: { projectId: ID; query: string; limit?: number }; result: string[] };
  "git.status": { params: { projectId: ID }; result: GitStatus };
  "git.diff": { params: { projectId: ID; path?: string; staged?: boolean }; result: { patch: string } };
  "git.fileAtHead": { params: { projectId: ID; path: string }; result: { content: string | null } };
  "git.stage": { params: { projectId: ID; paths: string[] }; result: { ok: true } };
  "git.unstage": { params: { projectId: ID; paths: string[] }; result: { ok: true } };
  "git.discard": { params: { projectId: ID; paths: string[] }; result: { ok: true } };
  "git.commit": { params: { projectId: ID; message: string }; result: { hash: string } };
  "git.log": { params: { projectId: ID; limit?: number }; result: GitCommit[] };
  "git.init": { params: { projectId: ID }; result: { ok: true } };
  "term.create": { params: { projectId: ID; cols: number; rows: number; shell?: string }; result: { termId: ID } };
  "term.input": { params: { termId: ID; data: string }; result: { ok: true } };
  "term.resize": { params: { termId: ID; cols: number; rows: number }; result: { ok: true } };
  "term.kill": { params: { termId: ID }; result: { ok: true } };
}

export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];

/** Server → client push events. */
export interface RpcEvents {
  "project.updated": Project;
  "project.removed": { id: ID };
  "thread.updated": Thread;
  "thread.removed": { id: ID };
  "message.created": Message;
  "message.updated": Message;
  /** streaming append to message.parts[partIndex] (text/thinking text, or tool_call output) */
  "message.delta": { threadId: ID; messageId: ID; partIndex: number; kind: "text" | "thinking" | "tool_output"; delta: string };
  "task.updated": Task;
  "run.updated": AgentRun;
  "approval.requested": ApprovalRequest;
  "approval.resolved": { id: ID; threadId: ID; decision: ApprovalDecision };
  "agents.updated": AgentProfile[];
  "account.updated": ProviderAccount;
  "account.removed": { id: ID };
  "login.updated": LoginFlow;
  "connector.updated": Connector;
  "connector.removed": { id: ID };
  "fs.changed": { projectId: ID; paths: string[] };
  "git.changed": { projectId: ID };
  "term.data": { termId: ID; data: string };
  "term.exit": { termId: ID; code: number | null };
  "settings.updated": Settings;
  "notify": { level: "info" | "success" | "warning" | "error"; title: string; body?: string; threadId?: ID };
}

export type EventName = keyof RpcEvents;

/** HTTP endpoints (non-WS):
 *  POST /api/attachments  (multipart, field "file")  -> Attachment
 *  GET  /api/attachments/:id                          -> raw bytes
 *  GET  /api/oauth/google/callback                    -> Google OAuth redirect target
 *  ALL  /mcp/:runToken                                -> HipIDE host-tools MCP bridge for CLI agents
 *  GET  /api/health                                   -> {ok:true}
 */
export const DEFAULT_PORT = 4317;
