/**
 * Tool contracts. FROZEN during the parallel build.
 */
import type { ContentPart, ID } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";

export type JsonSchema = Record<string, unknown>;

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON schema (type: object) */
  inputSchema: JsonSchema;
  /** read-only tools never need approval */
  readOnly: boolean;
  /** category for UI grouping: fs | shell | git | web | orchestration | connector | mcp */
  category: string;
}

export interface ToolContext {
  app: AppContext;
  projectId: ID;
  projectRoot: string;
  threadId: ID;
  agentId: ID;
  runId: ID;
  callId: string;
  signal: AbortSignal;
  /** stream partial output (e.g. shell) to the UI */
  onOutput?: (chunk: string) => void;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** extra parts to attach to the agent message (e.g. a diff) */
  parts?: ContentPart[];
}

export interface Tool extends ToolSpec {
  execute(input: any, tctx: ToolContext): Promise<ToolResult>;
  /** one-line summary for approval dialogs */
  summarize?(input: any): string;
}

export interface ToolRegistry {
  register(tool: Tool): void;
  unregister(name: string): void;
  get(name: string): Tool | undefined;
  list(): Tool[];
  /** tools allowed for an agent tool list (["*"] = all) */
  forAgent(allowed: string[]): Tool[];
}
