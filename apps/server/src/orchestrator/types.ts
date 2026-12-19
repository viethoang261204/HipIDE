/**
 * Internal contract between the run engine (orchestrator/engine.ts + index.ts)
 * and the team coordinator (orchestrator/team.ts + prompts.ts). FROZEN during the parallel build.
 */
import type { AgentProfile, AgentRun, ID, Message, Project, Task, Thread } from "@hipide/shared";
import type { ProviderMessage } from "../providers/types.ts";

export interface RunTrigger {
  kind: "user" | "task" | "agent_message" | "resume";
  messageId?: ID | null;
  fromAgentId?: ID | null;
}

export interface RunRequest {
  threadId: ID;
  agentId: ID;
  taskId?: ID | null;
  trigger: RunTrigger;
}

export interface RunEngine {
  /**
   * Enqueue an agent run. Guarantees: at most one active run per (thread, agent) – extra triggers
   * are coalesced and run after; global cap = settings.maxParallelRuns (default 20).
   * Returns the (queued) run.
   */
  enqueue(req: RunRequest): AgentRun;
  cancel(runId: ID): void;
  cancelThread(threadId: ID): void;
  activeRuns(threadId?: ID): AgentRun[];
}

export interface RunOutcome {
  run: AgentRun;
  /** concatenated final assistant text of the run */
  finalText: string;
  /** id of the agent message created for this run */
  messageId: ID | null;
}

export interface TeamCoordinator {
  /** which agents should respond to this user message (team threads: every member, unless someone is @mentioned) */
  routeUserMessage(thread: Thread, message: Message, mentionAgentIds: ID[]): ID[];
  /** full system prompt for a run */
  buildSystemPrompt(args: { thread: Thread; agent: AgentProfile; task: Task | null; project: Project; teammates: AgentProfile[] }): string;
  /** extra HipIDE tool names granted for this run (e.g. claim_task in a group chat) */
  extraTools(thread: Thread, agent: AgentProfile, task?: Task | null): string[];
  /**
   * Convert thread messages into this agent's provider history.
   * Messages by others are rendered as user-role text prefixed with "[Name]:"; internal DMs only visible to sender/recipient.
   * Must return alternating roles starting with "user".
   */
  buildHistory(args: { thread: Thread; agent: AgentProfile; messages: Message[]; task: Task | null; trigger: RunTrigger }): ProviderMessage[];
  /** called by the engine after every run ends (any status) */
  onRunFinished(outcome: RunOutcome): void;
  /** implementations behind Orchestrator.delegateTask / messageAgent */
  delegateTask(input: { threadId: ID; fromAgentId: ID; toAgentId: ID; title: string; description: string; dependsOn?: ID[]; parentTaskId?: ID | null }): Promise<{ taskId: ID }>;
  messageAgent(input: { threadId: ID; fromAgentId: ID; toAgentId: ID | null; text: string; visibility?: "public" | "internal" }): Promise<{ messageId: ID }>;
}
