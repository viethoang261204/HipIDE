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

/**
 * How much agents may do on their own in a chat:
 * manual = ask before edits and commands; accept-edits = edit project files, ask for the rest;
 * plan = look around and present a plan, change nothing; auto = run lower-risk actions, ask for risky ones.
 */
export type ChatMode = "manual" | "accept-edits" | "plan" | "auto";
export const CHAT_MODES: ChatMode[] = ["manual", "accept-edits", "plan", "auto"];

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
export type ThreadStatus = "idle" | "running" | "waiting-approval" | "error";

export interface Thread {
  id: ID;
  projectId: ID;
  title: string;
  /** solo = one agent answers; team = group chat, every participant answers and they share out work themselves */
  mode: ThreadMode;
  participantAgentIds: ID[];
  leadAgentId: ID | null;
  /** null = each agent's own permission mode */
  chatMode?: ChatMode | null;
  /** null = the account's / model's default */
  effort?: Effort | null;
  /** solo chats: use this model instead of the agent's own */
  model?: string | null;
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
  /** part of inputTokens that came from the provider's prompt cache */
  cachedTokens?: number;
  costUsd?: number;
}

/** tokens and cost of finished work, added up per local day, account, model and agent */
export interface UsageRow {
  /** local date, YYYY-MM-DD */
  day: string;
  accountId: ID | null;
  accountLabel: string;
  kind: ProviderKind | null;
  model: string;
  agentId: ID;
  agentName: string;
  runs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** null when the provider reports no price */
  costUsd: number | null;
}

export interface UsageThreadRow {
  threadId: ID;
  title: string;
  /** false when the chat was deleted since */
  exists: boolean;
  runs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
  lastAt: Millis;
}

/** one usage window of a subscription (5 hours, week…) */
export interface LimitWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: Millis;
}

export interface AccountLimits {
  accountId: ID;
  plan?: string;
  windows: LimitWindow[];
  error?: string;
  checkedAt: Millis;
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
  accountId?: ID | null;
  model?: string | null;
  /** chat mode the run started with */
  chatMode?: ChatMode | null;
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
  /** matched by .gitignore */
  ignored?: boolean;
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

export interface GitBlame {
  commits: Record<string, { author: string; time: Millis; summary: string }>;
  /** commit hash of each line; null = not committed yet */
  lines: Array<string | null>;
}

/** one version of a file: a commit, or a copy kept when it was saved in HipIDE */
export interface TimelineEntry {
  id: string;
  source: "git" | "save" | "agent" | "disk";
  time: Millis;
  /** commit message */
  label?: string;
  author?: string;
}

/** a terminal that is still running on the server */
export interface TerminalInfo {
  termId: ID;
  shell: string;
  /** recent output, to draw it again */
  data: string;
}

// ───────────────────────── Extensions ─────────────────────────

/** a search result of the Open VSX registry; id = "<publisher>.<name>" */
export interface MarketExtension {
  id: string;
  name: string;
  publisher: string;
  version: string;
  description: string;
  downloads: number;
  icon?: string;
}

export interface ExtensionInfo extends MarketExtension {
  themes: Array<{ label: string; type: "dark" | "light" }>;
  /** number of snippets */
  snippets: number;
}

/** a VS Code colour theme; rules use TextMate scopes */
export interface ExtensionTheme {
  label: string;
  type: "dark" | "light";
  colors: Record<string, string>;
  rules: Array<{ scopes: string[]; foreground?: string; fontStyle?: string }>;
}

export interface SnippetFile {
  /** VS Code language id; "" = see each item's scope */
  language: string;
  items: Array<{ name: string; prefixes: string[]; body: string; description: string; scope?: string }>;
}

export interface LiveServer {
  projectId: ID;
  port: number;
  /** origin, without a trailing slash */
  url: string;
}

/** a group the user made to sort chats in the side bar */
export interface ChatGroup {
  id: ID;
  name: string;
  threadIds: ID[];
}

export interface Settings {
  theme: "dark" | "light" | "system";
  defaultAgentId: ID | null;
  defaultLeadAgentId: ID | null;
  maxParallelRuns: number;
  locale: "vi" | "en";
  /** built-in extensions switched on or off by the user */
  extensions?: Record<string, boolean>;
  formatOnSave?: boolean;
  /** colour theme of an installed extension; null = HipIDE's own */
  colorTheme?: { ext: string; label: string } | null;
  chatGroups?: ChatGroup[];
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
    params: { projectId: ID; title?: string; mode?: ThreadMode; participantAgentIds?: ID[]; leadAgentId?: ID | null; chatMode?: ChatMode | null; effort?: Effort | null; model?: string | null };
    result: Thread;
  };
  "threads.update": { params: { id: ID; patch: Partial<Pick<Thread, "title" | "mode" | "participantAgentIds" | "leadAgentId" | "archived" | "pinned" | "chatMode" | "effort" | "model">> }; result: Thread };
  "threads.remove": { params: { id: ID }; result: { ok: true } };
  "messages.list": { params: { threadId: ID; before?: Millis; limit?: number }; result: Message[] };

  // usage
  /** days: how many local days back, today included; omitted = everything */
  "usage.summary": { params: { days?: number; projectId?: ID }; result: { rows: UsageRow[]; threads: UsageThreadRow[] } };
  /** plan limits of subscription accounts (cached for a minute unless refresh) */
  "usage.limits": { params: { refresh?: boolean }; result: AccountLimits[] };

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
  /** copies a file or folder; the server picks a free name when `to` exists */
  "fs.copy": { params: { projectId: ID; from: string; to: string }; result: { path: string } };
  /** show it in the file manager of the computer */
  "fs.reveal": { params: { projectId: ID; path: string }; result: { ok: true } };
  "timeline.list": { params: { projectId: ID; path: string }; result: TimelineEntry[] };
  /** the file in that version and in the one before it; null = it did not exist */
  "timeline.read": { params: { projectId: ID; path: string; id: string }; result: { before: string | null; after: string | null } };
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
  "git.blame": { params: { projectId: ID; path: string }; result: GitBlame | null };
  "git.init": { params: { projectId: ID }; result: { ok: true } };
  // extensions
  "ext.search": { params: { query?: string; category?: string; offset?: number }; result: { items: MarketExtension[]; total: number } };
  "ext.list": { params: {}; result: ExtensionInfo[] };
  "ext.install": { params: { id: string }; result: ExtensionInfo };
  "ext.uninstall": { params: { id: string }; result: { ok: true } };
  "ext.theme": { params: { id: string; label: string }; result: ExtensionTheme };
  "ext.snippets": { params: {}; result: SnippetFile[] };
  "live.list": { params: {}; result: LiveServer[] };
  /** path: file to open, relative to the project */
  "live.start": { params: { projectId: ID; path?: string }; result: { server: LiveServer; url: string } };
  "live.stop": { params: { projectId: ID }; result: { ok: true } };

  "term.create": { params: { projectId: ID; cols: number; rows: number; shell?: string; cwd?: string }; result: { termId: ID; shell: string } };
  "term.list": { params: { projectId: ID }; result: TerminalInfo[] };
  "term.shells": { params: Record<string, never>; result: Array<{ id: string; label: string }> };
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
  "ext.updated": ExtensionInfo[];
  "live.updated": LiveServer[];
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
