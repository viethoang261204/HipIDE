/**
 * Provider contracts. FROZEN during the parallel build.
 *
 * Two families:
 *  - "model" providers (anthropic-api, openai-compat, gemini-api): selfExecutesTools=false.
 *    `run` performs ONE model call (streamed). If the model asks for tools it emits `tool_call`
 *    events and finishes with stopReason "tool_use"; the orchestrator executes the tools
 *    (ctx.tools) and calls `run` again with tool_result blocks appended to history.
 *  - "agent" providers (claude-code, codex-cli, gemini-cli): selfExecutesTools=true.
 *    `run` drives a full agent turn with the CLI's built-in tools, reports them as
 *    `native_tool` events, asks approvals via input.requestApproval, and should register
 *    input.hostMcp (HipIDE host tools: delegate_task, message_agent, read_link, ...) as an MCP server.
 */
import type { AccountLimits, Effort, ID, ModelInfo, PermissionMode, ProviderAccount, ProviderKind, ProviderKindInfo, LoginFlow, ToolCallStatus, Usage } from "@hipide/shared";
import type { ToolSpec } from "../tools/types.ts";

export interface AccountWithSecret extends ProviderAccount {
  /** decrypted API key / token, if any */
  secret: string | null;
}

export type ProviderBlock =
  | { type: "text"; text: string }
  | { type: "image"; mime: string; dataBase64: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean }
  /** opaque provider-specific block that must be replayed verbatim (e.g. Anthropic thinking blocks) */
  | { type: "raw"; provider: ProviderKind; data: unknown };

export interface ProviderMessage {
  role: "user" | "assistant";
  content: ProviderBlock[];
}

export interface RunInput {
  account: AccountWithSecret;
  model: string;
  system: string;
  history: ProviderMessage[];
  /** tools the model may call (model providers) */
  tools: ToolSpec[];
  cwd: string;
  permissionMode: PermissionMode;
  /** chosen for this chat; unset = the account's own setting. Providers without it ignore it */
  effort?: Effort | null;
  signal: AbortSignal;
  /** agent providers: resume key returned earlier by a `session` event for this (thread, agent) */
  sessionKey?: string | null;
  /** agent providers: HipIDE host tools over MCP (streamable HTTP) */
  hostMcp?: { name: string; url: string } | null;
  /** agent providers: extra MCP servers from user connectors */
  extraMcpServers?: Array<{ name: string; config: Record<string, unknown> }>;
  /** agent providers: ask the user; resolves when the user decides */
  requestApproval?: (req: { callId: string; tool: string; input: unknown; summary: string }) => Promise<"allow" | "deny">;
  meta: { threadId: ID; agentId: ID; runId: ID };
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** model providers: the model wants HipIDE to run a tool */
  | { type: "tool_call"; callId: string; name: string; input: unknown }
  /** agent providers: a tool the CLI ran (or is running) itself, for display */
  | { type: "native_tool"; callId: string; name: string; input: unknown; status: ToolCallStatus; output?: string; isError?: boolean }
  /** model providers: blocks to append to history as the assistant message (incl. raw thinking blocks) */
  | { type: "assistant_blocks"; blocks: ProviderBlock[] }
  | { type: "usage"; usage: Usage }
  | { type: "session"; sessionKey: string }
  | { type: "activity"; text: string }
  | { type: "done"; stopReason: "end_turn" | "tool_use" | "max_tokens" | "cancelled" | "refusal" | "error" }
  | { type: "error"; message: string };

export interface Provider {
  info: ProviderKindInfo;
  listModels(account: AccountWithSecret): Promise<ModelInfo[]>;
  /** verify credentials / CLI login; return email when discoverable */
  test(account: AccountWithSecret): Promise<{ ok: boolean; message?: string; email?: string }>;
  /** account providers: begin an interactive login (CLI login, OAuth...). Progress via getLogin / login.updated event */
  startLogin?(opts: { label?: string; options?: Record<string, string> }, onUpdate: (flow: LoginFlow) => void): Promise<LoginFlow>;
  submitLoginCode?(loginId: ID, code: string): Promise<LoginFlow>;
  /** plan limits of a subscription account (no model call); null = this account has none */
  limits?(account: AccountWithSecret): Promise<Pick<AccountLimits, "plan" | "windows"> | null>;
  run(input: RunInput, onEvent: (e: ProviderEvent) => void): Promise<void>;
}

export interface ProviderRegistry {
  register(p: Provider): void;
  get(kind: ProviderKind): Provider;
  list(): Provider[];
  /** account + decrypted secret */
  accountWithSecret(accountId: ID): AccountWithSecret;
}
