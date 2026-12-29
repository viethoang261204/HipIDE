/**
 * Orchestration tools (claim_task, delegate_task, message_agent, list_agents, list_tasks, update_task, report_to_user).
 * Registered into ctx.tools when the team coordinator is created.
 */
import type { TaskStatus } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import type { Tool, ToolContext, ToolResult } from "../tools/types.ts";
import type { TeamInternal } from "./team.ts";

const STATUSES: TaskStatus[] = ["todo", "in_progress", "blocked", "review", "done", "failed", "cancelled"];

function err(content: string): ToolResult {
  return { content, isError: true };
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim();
}

function strList(v: unknown): string[] {
  if (v == null || v === "") return [];
  if (Array.isArray(v)) return v.map(str).filter(Boolean);
  return str(v)
    .split(/[\s,]+/)
    .filter(Boolean);
}

const BOARD_CLOSED = "The chat is in plan mode: nobody takes or hands out tasks until the user approves the plan. Write the split into the plan instead.";

async function guard(fn: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    return err((e as Error)?.message || String(e));
  }
}

export function registerTeamTools(ctx: AppContext, team: TeamInternal): void {
  const tools: Tool[] = [
    {
      name: "claim_task",
      category: "orchestration",
      readOnly: false,
      description:
        "Group chat: take a piece of work yourself. Give title + description for new work, or task_id to take a task that is open, blocked or failed (also to resume your own). It goes on the board everybody sees, and you start working on it after this message. " +
        "If somebody changed the board in the meantime nothing is taken and you get the new board: read it, then decide again.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short title of the part you take" },
          description: { type: "string", description: "What you will do, which files you will touch, how you will check it" },
          task_id: { type: "string", description: "Take this existing task instead of creating one" },
          depends_on: { type: "array", items: { type: "string" }, description: "Task ids that must be done first" },
        },
        additionalProperties: false,
      },
      summarize: (i: any) => `Take "${str(i?.title) || str(i?.task_id)}"`,
      execute: (input: any, t: ToolContext) =>
        guard(() => {
          const taskId = str(input?.task_id ?? input?.taskId);
          const title = str(input?.title);
          if (team.threadOrThrow(t.threadId).chatMode === "plan") return err(BOARD_CLOSED);
          if (!taskId && !title) return err("Give a 'title' (new work) or a 'task_id' (existing task).");
          const { task, note } = team.claim(
            { threadId: t.threadId, agentId: t.agentId, taskId: taskId || null, title, description: str(input?.description), dependsOn: strList(input?.depends_on ?? input?.dependsOn) },
            t.runId,
          );
          if (!task) return { content: note };
          return { content: `It is yours: "${task.title}" (id ${task.id}). ${note}`, parts: [{ type: "task_ref", taskId: task.id }] };
        }),
    },
    {
      name: "delegate_task",
      category: "orchestration",
      readOnly: false,
      description:
        "Delegate a concrete, self-contained task to a teammate (by name or id). The task is tracked on the thread's task board and the assignee starts working on it automatically (in parallel with other agents) once its dependencies are done. " +
        "Write the description so the assignee can work without asking: goal, files/areas to touch (and not to touch), constraints, context/links, and acceptance criteria. Returns the task id (use it in depends_on of later tasks). You are woken up automatically when your delegated tasks finish.",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Assignee agent name or id (see list_agents)" },
          title: { type: "string", description: "Short imperative title, e.g. 'Add login API endpoint'" },
          description: { type: "string", description: "Detailed instructions with acceptance criteria" },
          depends_on: { type: "array", items: { type: "string" }, description: "Task ids that must be done before this task starts" },
          parent_task_id: { type: "string", description: "Optional parent task id (for sub-tasks)" },
        },
        required: ["agent", "title", "description"],
        additionalProperties: false,
      },
      summarize: (i: any) => `Delegate "${str(i?.title)}" to ${str(i?.agent)}`,
      execute: (input: any, t: ToolContext) =>
        guard(async () => {
          const thread = team.threadOrThrow(t.threadId);
          if (thread.chatMode === "plan") return err(BOARD_CLOSED);
          const ref = str(input?.agent ?? input?.assignee);
          if (!ref) return err("Missing 'agent'. " + team.describeAgents(thread, t.agentId));
          const title = str(input?.title);
          if (!title) return err("Missing 'title'.");
          const description = str(input?.description);
          if (!description) return err("Missing 'description' – give the assignee self-contained instructions and acceptance criteria.");
          const a = team.resolveAgent(thread, ref);
          if ("error" in a) return err(a.error);
          if (a.id === t.agentId) return err("You cannot delegate a task to yourself – just do it, or pick a teammate.");
          const stale = thread.mode === "team" ? team.staleBoard(t.threadId, t.agentId, t.runId) : null;
          if (stale) return { content: stale };
          const { task, note } = await team.delegate(
            {
              threadId: t.threadId,
              fromAgentId: t.agentId,
              toAgentId: a.id,
              title,
              description,
              dependsOn: strList(input?.depends_on ?? input?.dependsOn),
              parentTaskId: str(input?.parent_task_id ?? input?.parentTaskId) || null,
            },
            t.runId,
          );
          return {
            content: `Task created: id=${task.id} "${task.title}" → ${a.name} [${task.status}]. ${note}`,
            parts: [{ type: "task_ref", taskId: task.id }],
          };
        }),
    },
    {
      name: "message_agent",
      category: "orchestration",
      readOnly: false,
      description:
        "Send a message to a teammate (by name or id) – this wakes them up so they can act or answer. Use \"user\" to post a visible message to the human, or \"all\" to broadcast to every agent in the thread. " +
        "Only send actionable content (questions, answers, hand-offs, findings); do not send acknowledgements.",
      inputSchema: {
        type: "object",
        properties: {
          agent: { type: "string", description: "Recipient: agent name or id, \"user\" or \"all\"" },
          text: { type: "string", description: "Message text (Markdown)" },
        },
        required: ["agent", "text"],
        additionalProperties: false,
      },
      summarize: (i: any) => `Message ${str(i?.agent)}: ${str(i?.text).slice(0, 80)}`,
      execute: (input: any, t: ToolContext) =>
        guard(async () => {
          const thread = team.threadOrThrow(t.threadId);
          const ref = str(input?.agent ?? input?.to);
          const text = str(input?.text ?? input?.message);
          if (!text) return err("Missing 'text'.");
          if (!ref) return err("Missing 'agent'. Use an agent name, \"user\" or \"all\".");
          const lc = ref.toLowerCase().replace(/^@/, "");
          if (lc === "user" || lc === "human" || lc === "người dùng") {
            const { note } = await team.sendAgentMessage({ threadId: t.threadId, fromAgentId: t.agentId, toAgentId: null, text, visibility: "public" }, t.runId);
            return { content: note };
          }
          if (lc === "all" || lc === "everyone" || lc === "team") {
            const { note } = await team.sendAgentMessage(
              { threadId: t.threadId, fromAgentId: t.agentId, toAgentId: null, text, visibility: "public", broadcast: true },
              t.runId,
            );
            return { content: note };
          }
          const a = team.resolveAgent(thread, ref);
          if ("error" in a) return err(a.error);
          if (a.id === t.agentId) return err("You cannot message yourself.");
          const { note } = await team.sendAgentMessage({ threadId: t.threadId, fromAgentId: t.agentId, toAgentId: a.id, text, visibility: "internal" }, t.runId);
          return { content: note };
        }),
    },
    {
      name: "list_agents",
      category: "orchestration",
      readOnly: true,
      description: "List agents available in this thread (name, role, busy/idle, description) and other enabled agents that can be pulled in.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: (_input: any, t: ToolContext) =>
        guard(() => {
          const thread = team.threadOrThrow(t.threadId);
          return { content: team.describeAgents(thread, t.agentId) };
        }),
    },
    {
      name: "list_tasks",
      category: "orchestration",
      readOnly: true,
      description: "List the tasks of this thread with id, status, assignee, dependencies and result summaries.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: (_input: any, t: ToolContext) =>
        guard(() => {
          const thread = team.threadOrThrow(t.threadId);
          return { content: team.describeTasks(thread) };
        }),
    },
    {
      name: "update_task",
      category: "orchestration",
      readOnly: false,
      description:
        "Update a task's status. When you finish your assigned task call this with status \"done\" (or \"failed\" / \"blocked\" with the reason) and a concise result summary: what changed (files), how it was verified, open issues. The delegator reads this summary.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string", description: "Task id" },
          status: { type: "string", enum: STATUSES, description: "New status" },
          result: { type: "string", description: "Result summary (required for done/failed/blocked)" },
        },
        required: ["task_id", "status"],
        additionalProperties: false,
      },
      summarize: (i: any) => `Mark task ${str(i?.task_id)} as ${str(i?.status)}`,
      execute: (input: any, t: ToolContext) =>
        guard(() => {
          let taskId = str(input?.task_id ?? input?.taskId ?? input?.id);
          if (!taskId) {
            // default to the task of the current run
            const run = ctx.repos.runs.get(t.runId);
            if (run?.taskId) taskId = run.taskId;
          }
          if (!taskId) return err("Missing 'task_id'. Use list_tasks to see task ids.");
          const status = str(input?.status).toLowerCase().replace(/[\s-]+/g, "_") as TaskStatus;
          if (!STATUSES.includes(status)) return err(`Invalid status "${str(input?.status)}". Use one of: ${STATUSES.join(", ")}.`);
          const result = str(input?.result ?? input?.summary);
          if ((status === "done" || status === "failed" || status === "blocked") && !result) {
            return err(`Please include a 'result' summary when marking a task ${status}.`);
          }
          const task = team.updateTaskFromAgent({ threadId: t.threadId, agentId: t.agentId, runId: t.runId, taskId, status, result: result || undefined });
          return {
            content: `Task ${task.id} "${task.title}" is now ${task.status}.${status === "done" ? " Finish with a short wrap-up message." : ""}`,
            parts: [{ type: "task_ref", taskId: task.id }],
          };
        }),
    },
    {
      name: "report_to_user",
      category: "orchestration",
      readOnly: false,
      description: "Post a visible message to the user in the thread (progress update or final report). Keep it concise and in the user's language.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "Message for the user (Markdown)" } },
        required: ["text"],
        additionalProperties: false,
      },
      summarize: (i: any) => `Report: ${str(i?.text).slice(0, 80)}`,
      execute: (input: any, t: ToolContext) =>
        guard(() => {
          const text = str(input?.text ?? input?.message);
          if (!text) return err("Missing 'text'.");
          team.threadOrThrow(t.threadId);
          team.postPublic(t.threadId, t.agentId, text, t.runId);
          return { content: "Reported to the user." };
        }),
    },
  ];

  for (const tool of tools) {
    try {
      ctx.tools.unregister(tool.name);
    } catch {
      /* not registered yet */
    }
    ctx.tools.register(tool);
  }
}
