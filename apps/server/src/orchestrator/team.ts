/**
 * Team coordinator: routing of user messages, system prompts, per-agent history,
 * task delegation / hand-off and agent↔agent messaging with loop protection.
 *
 * A team thread is a group chat of equals: every member answers the user, members wake each other by
 * writing @Name, and work is claimed or handed over on a shared task board. Claims are optimistic: if the
 * board changed since the member last saw it, the claim is returned with the new board instead of applied,
 * so members answering at the same moment don't take the same job. Work starts once nobody is talking
 * any more, so every member works from the complete agreement.
 */
import fs from "node:fs";
import path from "node:path";
import { attachmentToBlocks } from "./links.ts";
import type { AgentProfile, AgentRun, ContentPart, ID, Message, Project, Task, TaskStatus, Thread } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import type { ProviderBlock, ProviderMessage } from "../providers/types.ts";
import type { RunEngine, RunOutcome, RunRequest, RunTrigger, TeamCoordinator } from "./types.ts";
import {
  LIMIT_TEXT,
  agentMessageTurnHint,
  batchSummaryText,
  buildSystemPromptText,
  boardText,
  clip,
  delegationMessageText,
  isStockPersona,
  taskCompletedText,
  taskTurnText,
  teamWrapUpText,
  type RosterEntry,
} from "./prompts.ts";
import { registerTeamTools } from "./team-tools.ts";

const CLI_KINDS = new Set(["claude-code", "codex-cli", "gemini-cli"]);
const TERMINAL: TaskStatus[] = ["done", "failed", "cancelled"];
const SETTLED: TaskStatus[] = ["done", "failed", "cancelled", "blocked", "review"];
const ACTIVE_RUN = new Set(["queued", "running", "waiting-approval"]);

const HISTORY_BUDGET = 150_000;
const IMAGE_COST = 3_000;
const MAX_TEXT_ATTACHMENT_CHARS = 60_000;
const IMAGE_RECENT_MESSAGES = 8;


/** Internal API used by team-tools.ts (superset of TeamCoordinator). */
export interface TeamInternal extends TeamCoordinator {
  ctx: AppContext;
  engine: RunEngine;
  threadOrThrow(threadId: ID): Thread;
  /** resolve "name" / id / @name; returns error text listing valid names on failure */
  resolveAgent(thread: Thread, ref: string): AgentProfile | { error: string };
  delegate(input: DelegateInput, viaRunId: ID | null): Promise<{ task: Task; note: string }>;
  /** take a new or an open task yourself; `task: null` = not taken, see the note */
  claim(input: ClaimInput, runId: ID): { task: Task | null; note: string };
  /** the board changed since this run last saw it → text to show the agent, else null */
  staleBoard(threadId: ID, agentId: ID, runId: ID): string | null;
  sendAgentMessage(input: AgentMessageInput, viaRunId: ID | null): Promise<{ message: Message; note: string }>;
  updateTaskFromAgent(input: { threadId: ID; agentId: ID; runId: ID | null; taskId: ID; status: TaskStatus; result?: string }): Task;
  describeAgents(thread: Thread, selfId: ID): string;
  describeTasks(thread: Thread): string;
  postPublic(threadId: ID, agentId: ID, text: string, runId: ID | null): Message;
}

export interface DelegateInput {
  threadId: ID;
  fromAgentId: ID;
  toAgentId: ID;
  title: string;
  description: string;
  dependsOn?: ID[];
  parentTaskId?: ID | null;
}

export interface ClaimInput {
  threadId: ID;
  agentId: ID;
  /** existing open task; otherwise title + description create one */
  taskId?: ID | null;
  title?: string;
  description?: string;
  dependsOn?: ID[];
}

export interface AgentMessageInput {
  threadId: ID;
  fromAgentId: ID;
  /** null = to the user / whole thread */
  toAgentId: ID | null;
  text: string;
  visibility?: "public" | "internal";
  /** wake all other participants (broadcast) */
  broadcast?: boolean;
}

interface ThreadBudget {
  runs: number;
  limitNotified: boolean;
  /** when the current user message arrived */
  since: number;
  wrapUps: number;
  wrappedAt: number;
}

export function createTeamCoordinator(ctx: AppContext, engine: RunEngine): TeamCoordinator {
  const budgets = new Map<ID, ThreadBudget>();
  const runDepth = new Map<ID, number>();
  /** thread:creator → finished task ids not yet reported to the creator */
  const unreported = new Map<string, Set<ID>>();
  /** tasks whose completion was already processed */
  const handled = new Set<ID>();
  /** task board revision per thread, and the revision each (thread, agent, task) conversation last saw */
  const boardRev = new Map<ID, number>();
  const boardSeen = new Map<string, number>();
  /** when a conversation last got a stale board back; its other calls of that same step are stale too */
  const boardBounced = new Map<string, number>();
  /** runs whose onRunFinished is being processed (the engine still lists them as active) */
  const closing = new Set<ID>();
  /** (thread, agent) → mention that arrived while the agent was working; answered when the task is over */
  const waitingMentions = new Map<string, { req: RunRequest; depth: number }>();
  const scheduleTimers = new Map<ID, ReturnType<typeof setTimeout>>();

  const settings = () => {
    try {
      return ctx.repos.settings.get();
    } catch {
      return null;
    }
  };
  const maxHops = () => num(settings()?.["teamMaxHops"], 12);
  const maxRuns = () => num(settings()?.["teamMaxRunsPerMessage"], 40);
  /** how many times members may answer each other after one user message (work hand-overs use maxHops) */
  const maxTalkHops = () => num(settings()?.["teamMaxTalkHops"], 6);

  // ───────────── helpers ─────────────
  const allAgents = (): AgentProfile[] => {
    try {
      return ctx.repos.agents.list();
    } catch {
      return [];
    }
  };
  const agentById = (id: ID | null | undefined): AgentProfile | null => (id ? safe(() => ctx.repos.agents.get(id)) ?? null : null);
  const nameOf = (id: ID | null | undefined): string => (id ? agentById(id)?.name ?? "agent" : "User");

  function threadOrThrow(threadId: ID): Thread {
    const t = ctx.repos.threads.get(threadId);
    if (!t) throw new RpcError("not_found", `Thread ${threadId} not found`);
    return t;
  }

  const boardKey = (threadId: ID, agentId: ID, taskId: ID | null | undefined) => `${threadId}:${agentId}:${taskId ?? ""}`;
  const markBoardSeen = (threadId: ID, agentId: ID, taskId: ID | null | undefined) => boardSeen.set(boardKey(threadId, agentId, taskId), boardRev.get(threadId) ?? 0);
  const taskOfRun = (runId: ID | null) => (runId ? safe(() => ctx.repos.runs.get(runId))?.taskId ?? null : null);

  /** a member put work on the board: everybody else's view is now outdated, their own is not */
  function boardChanged(threadId: ID, agentId: ID, runId: ID | null) {
    boardRev.set(threadId, (boardRev.get(threadId) ?? 0) + 1);
    markBoardSeen(threadId, agentId, taskOfRun(runId));
  }

  function staleBoard(threadId: ID, agentId: ID, runId: ID): string | null {
    const taskId = taskOfRun(runId);
    const k = boardKey(threadId, agentId, taskId);
    const rev = boardRev.get(threadId) ?? 0;
    const sameStep = Date.now() - (boardBounced.get(k) ?? 0) < 400;
    if (!sameStep) {
      if ((boardSeen.get(k) ?? rev) === rev) return null;
      boardBounced.set(k, Date.now());
    }
    markBoardSeen(threadId, agentId, taskId);
    return (
      "NOT done: teammates put work on the board while you were writing. The board now:\n" +
      describeTasks(threadOrThrow(threadId)) +
      "\n\nIf your part is already covered, don't take it again: pick something nobody has, or leave it to them and say so. If it is still free, call the tool again."
    );
  }

  function isCliAgent(agent: AgentProfile): boolean {
    let accountId = agent.accountId;
    if (!accountId) {
      const def = settings()?.["defaultAccountId"];
      accountId = typeof def === "string" ? def : null;
    }
    let acc = accountId ? safe(() => ctx.repos.accounts.get(accountId!)) : null;
    if (!acc) acc = safe(() => ctx.repos.accounts.list().find((a) => a.status === "connected")) ?? null;
    return !!acc && CLI_KINDS.has(acc.kind);
  }

  function activeRuns(threadId: ID): AgentRun[] {
    try {
      return engine.activeRuns(threadId);
    } catch {
      return [];
    }
  }

  function budget(threadId: ID): ThreadBudget {
    let b = budgets.get(threadId);
    if (!b) budgets.set(threadId, (b = { runs: 0, limitNotified: false, since: 0, wrapUps: 0, wrappedAt: 0 }));
    return b;
  }

  function postSystem(threadId: ID, text: string, toAgentId: ID | null = null, visibility: "public" | "internal" = "public"): Message {
    const m = ctx.repos.messages.create({
      threadId,
      role: "system",
      agentId: null,
      toAgentId,
      visibility,
      parts: [{ type: "text", text }],
      streaming: false,
      runId: null,
      replyToId: null,
    });
    ctx.bus.emit("message.created", m);
    return m;
  }

  function postAgent(threadId: ID, agentId: ID, toAgentId: ID | null, visibility: "public" | "internal", parts: ContentPart[], runId: ID | null): Message {
    const m = ctx.repos.messages.create({
      threadId,
      role: "agent",
      agentId,
      toAgentId,
      visibility,
      parts,
      streaming: false,
      runId,
      replyToId: null,
    });
    ctx.bus.emit("message.created", m);
    touchThread(threadId);
    return m;
  }

  function touchThread(threadId: ID) {
    try {
      const t = ctx.repos.threads.update(threadId, { updatedAt: Date.now() } as Partial<Thread>);
      ctx.bus.emit("thread.updated", t);
    } catch {
      /* ignore */
    }
  }

  function updateTask(id: ID, patch: Partial<Omit<Task, "id" | "threadId" | "createdAt">>): Task {
    const t = ctx.repos.tasks.update(id, { ...patch, updatedAt: Date.now() } as Partial<Task>);
    ctx.bus.emit("task.updated", t);
    return t;
  }

  function ensureParticipant(thread: Thread, agentId: ID): Thread {
    if (thread.participantAgentIds.includes(agentId)) return thread;
    try {
      const t = ctx.repos.threads.update(thread.id, { participantAgentIds: [...thread.participantAgentIds, agentId] });
      ctx.bus.emit("thread.updated", t);
      return t;
    } catch (e) {
      ctx.log.warn("team: failed to add participant", e);
      return thread;
    }
  }

  /**
   * Enqueue an auto-triggered run with loop protection.
   * depth = number of agent→agent hops since the last user message.
   */
  function autoEnqueue(req: RunRequest, depth: number): AgentRun | null {
    const b = budget(req.threadId);
    if (depth > maxHops()) {
      if (!b.limitNotified) {
        b.limitNotified = true;
        postSystem(req.threadId, LIMIT_TEXT.hops(maxHops()));
      }
      return null;
    }
    if (b.runs >= maxRuns()) {
      if (!b.limitNotified) {
        b.limitNotified = true;
        postSystem(req.threadId, LIMIT_TEXT.runs(maxRuns()));
      }
      return null;
    }
    try {
      const run = engine.enqueue(req);
      b.runs++;
      if (!runDepth.has(run.id)) runDepth.set(run.id, depth);
      if (runDepth.size > 5000) {
        const first = runDepth.keys().next().value;
        if (first) runDepth.delete(first);
      }
      return run;
    } catch (e) {
      ctx.log.error("team: enqueue failed", e);
      return null;
    }
  }

  const depthOf = (runId: ID | null | undefined) => (runId ? runDepth.get(runId) ?? 0 : 0);

  function resolveAgent(thread: Thread, ref: string): AgentProfile | { error: string } {
    const raw = String(ref ?? "").trim().replace(/^@/, "");
    const agents = allAgents().filter((a) => a.enabled);
    const lc = raw.toLowerCase();
    const found =
      agents.find((a) => a.id === raw) ??
      agents.find((a) => a.name.toLowerCase() === lc) ??
      agents.find((a) => a.name.toLowerCase().replace(/\s+/g, "") === lc.replace(/\s+/g, "")) ??
      (lc.length >= 2 ? matchUnique(agents, (a) => a.name.toLowerCase().startsWith(lc)) : undefined) ??
      (lc.length >= 2 ? matchUnique(agents.filter((a) => thread.participantAgentIds.includes(a.id)), (a) => a.role === lc) : undefined);
    if (found) return found;
    const inThread = agents.filter((a) => thread.participantAgentIds.includes(a.id)).map((a) => `${a.name} (${a.role})`);
    const others = agents.filter((a) => !thread.participantAgentIds.includes(a.id)).map((a) => `${a.name} (${a.role})`);
    return {
      error: `Unknown agent "${raw}". Agents in this thread: ${inThread.join(", ") || "none"}${others.length ? `. Other available agents: ${others.join(", ")}` : ""}.`,
    };
  }

  // ───────────── delegation ─────────────
  async function delegate(input: DelegateInput, viaRunId: ID | null): Promise<{ task: Task; note: string }> {
    let thread = threadOrThrow(input.threadId);
    const to = agentById(input.toAgentId);
    if (!to) throw new RpcError("not_found", `Agent ${input.toAgentId} not found`);
    if (!to.enabled) throw new RpcError("disabled", `Agent ${to.name} is disabled`);
    const title = String(input.title ?? "").trim();
    if (!title) throw new RpcError("invalid", "title is required");
    const existing = ctx.repos.tasks.listByThread(thread.id);
    const deps = (input.dependsOn ?? []).filter(Boolean);
    for (const d of deps) {
      if (!existing.some((t) => t.id === d)) {
        throw new RpcError(
          "invalid",
          `Unknown task id in depends_on: ${d}. Existing tasks: ${existing.map((t) => `${t.id} "${t.title}"`).join(", ") || "none"}`,
        );
      }
    }
    if (input.parentTaskId && !existing.some((t) => t.id === input.parentTaskId)) {
      throw new RpcError("invalid", `Unknown parent_task_id ${input.parentTaskId}`);
    }
    thread = ensureParticipant(thread, to.id);

    const task0 = ctx.repos.tasks.create({
      threadId: thread.id,
      parentTaskId: input.parentTaskId ?? null,
      title,
      description: String(input.description ?? "").trim(),
      assigneeAgentId: to.id,
      createdByAgentId: input.fromAgentId || null,
      status: "todo",
      dependsOn: deps,
      order: existing.reduce((m, t) => Math.max(m, t.order ?? 0), 0) + 1,
    });
    ctx.bus.emit("task.updated", task0);
    if (input.fromAgentId) boardChanged(thread.id, input.fromAgentId, viaRunId);

    // in a group chat the sender says it in their own message
    if (input.fromAgentId && thread.mode !== "team") {
      postAgent(
        thread.id,
        input.fromAgentId,
        to.id,
        "internal",
        [
          { type: "text", text: delegationMessageText(task0, to.name) },
          { type: "task_ref", taskId: task0.id },
        ],
        viaRunId,
      );
    }

    const depsTasks = deps.map((d) => existing.find((t) => t.id === d)!).filter(Boolean);
    const badDep = depsTasks.find((t) => t.status === "failed" || t.status === "cancelled");
    let note: string;
    if (badDep) {
      updateTask(task0.id, { status: "blocked", result: `Dependency "${badDep.title}" ${badDep.status}.` });
      note = `Task created but BLOCKED: dependency "${badDep.title}" is ${badDep.status}.`;
    } else if (thread.mode === "team" && viaRunId) {
      // started by onRunFinished once the conversation is over
      note = `${to.name} starts when everybody has finished talking${deps.length ? " and its dependencies are done" : ""}.`;
    } else {
      const started = tryStart(task0.id, depthOf(viaRunId) + 1);
      const waitingDeps = depsTasks.filter((t) => t.status !== "done");
      note = started
        ? `${to.name} started working on it.`
        : waitingDeps.length
          ? `It will start automatically when ${waitingDeps.map((t) => `"${t.title}"`).join(", ")} ${waitingDeps.length > 1 ? "are" : "is"} done.`
          : `${to.name} is busy with another task; it will start right after.`;
    }
    return { task: ctx.repos.tasks.get(task0.id) ?? task0, note };
  }

  function claim(input: ClaimInput, runId: ID): { task: Task | null; note: string } {
    const thread = threadOrThrow(input.threadId);
    const later = "Work on it starts by itself once everybody has finished talking.";
    if (input.taskId) {
      const task = ctx.repos.tasks.get(input.taskId);
      if (!task || task.threadId !== thread.id) throw new RpcError("not_found", `Unknown task_id ${input.taskId}.\n${describeTasks(thread)}`);
      const free = task.status === "todo" ? !task.assigneeAgentId || task.assigneeAgentId === input.agentId : task.status !== "in_progress" && task.status !== "done";
      if (!free) return { task: null, note: `"${task.title}" is ${task.status} and belongs to ${nameOf(task.assigneeAgentId)}. Leave it to them.` };
      handled.delete(task.id);
      const extra = input.description?.trim();
      const taken = updateTask(task.id, {
        assigneeAgentId: input.agentId,
        status: "todo",
        ...(extra && extra !== task.description ? { description: `${task.description}\n\nUpdate: ${extra}`.trim() } : {}),
      });
      boardChanged(thread.id, input.agentId, runId);
      return { task: taken, note: later };
    }
    const title = String(input.title ?? "").trim();
    if (!title) throw new RpcError("invalid", "title is required");
    const stale = staleBoard(thread.id, input.agentId, runId);
    if (stale) return { task: null, note: stale };
    const existing = ctx.repos.tasks.listByThread(thread.id);
    const dependsOn = input.dependsOn ?? [];
    const unknown = dependsOn.find((d) => !existing.some((t) => t.id === d));
    if (unknown) throw new RpcError("invalid", `Unknown task id in depends_on: ${unknown}.\n${describeTasks(thread)}`);
    const task = ctx.repos.tasks.create({
      threadId: thread.id,
      parentTaskId: null,
      title,
      description: String(input.description ?? "").trim(),
      assigneeAgentId: input.agentId,
      createdByAgentId: input.agentId,
      status: "todo",
      dependsOn,
      order: existing.reduce((m, t) => Math.max(m, t.order ?? 0), 0) + 1,
    });
    ctx.bus.emit("task.updated", task);
    boardChanged(thread.id, input.agentId, runId);
    return { task, note: dependsOn.length ? "It starts by itself when its dependencies are done." : later };
  }

  function stillTalking(threadId: ID): boolean {
    return safe(() => ctx.repos.threads.get(threadId))?.mode === "team" && activeRuns(threadId).some((r) => !r.taskId && !closing.has(r.id));
  }

  /** start a todo task if its deps are done and its assignee has no other task in progress */
  function tryStart(taskId: ID, depth: number): boolean {
    const task = ctx.repos.tasks.get(taskId);
    if (!task || task.status !== "todo" || !task.assigneeAgentId) return false;
    if (stillTalking(task.threadId)) return false; // onRunFinished tries again
    const all = ctx.repos.tasks.listByThread(task.threadId);
    const byId = new Map(all.map((t) => [t.id, t]));
    if (!task.dependsOn.every((d) => byId.get(d)?.status === "done" || !byId.has(d))) return false;
    const runs = activeRuns(task.threadId);
    const assigneeBusyOnTask = all.some(
      (t) =>
        t.id !== task.id &&
        t.assigneeAgentId === task.assigneeAgentId &&
        t.status === "in_progress" &&
        runs.some((r) => r.taskId === t.id && ACTIVE_RUN.has(r.status)),
    );
    if (assigneeBusyOnTask) return false;
    const assignee = agentById(task.assigneeAgentId);
    if (!assignee || !assignee.enabled) return false;
    updateTask(task.id, { status: "in_progress" });
    handled.delete(task.id);
    const run = autoEnqueue(
      { threadId: task.threadId, agentId: task.assigneeAgentId, taskId: task.id, trigger: { kind: "task", fromAgentId: task.createdByAgentId } },
      depth,
    );
    if (!run) {
      updateTask(task.id, { status: "todo" });
      return false;
    }
    return true;
  }

  /** start every ready agent-created task in a thread; cascade blocked deps */
  function scheduleReady(threadId: ID, depth: number) {
    let all: Task[];
    try {
      all = ctx.repos.tasks.listByThread(threadId);
    } catch {
      return;
    }
    const byId = new Map(all.map((t) => [t.id, t]));
    for (const t of all) {
      if (t.status !== "todo" || !t.createdByAgentId || !t.assigneeAgentId) continue;
      const bad = t.dependsOn.map((d) => byId.get(d)).find((d) => d && (d.status === "failed" || d.status === "cancelled"));
      if (bad) {
        const blocked = updateTask(t.id, { status: "blocked", result: `Dependency "${bad.title}" ${bad.status}; not started.` });
        byId.set(t.id, blocked);
        onTaskSettled(blocked, null, depth, false);
        continue;
      }
      tryStart(t.id, depth);
    }
  }

  function scheduleSoon(threadId: ID) {
    if (scheduleTimers.has(threadId)) return;
    scheduleTimers.set(
      threadId,
      setTimeout(() => {
        scheduleTimers.delete(threadId);
        try {
          scheduleReady(threadId, 1);
        } catch (e) {
          ctx.log.warn("team: scheduleReady failed", e);
        }
      }, 50),
    );
  }

  /**
   * A task reached a settled state (done/failed/cancelled/blocked/review): post the result to the
   * delegator, start dependents, and wake the delegator when its batch is finished (or one failed).
   */
  function onTaskSettled(task: Task, viaRunId: ID | null, depth: number, notifyCancelled: boolean) {
    if (handled.has(task.id)) return;
    handled.add(task.id);
    const creator = task.createdByAgentId;
    if (safe(() => ctx.repos.threads.get(task.threadId))?.mode === "team") {
      // the result is already in the chat (the task run's own message)
      scheduleReady(task.threadId, depth);
      return;
    }
    if (creator && task.assigneeAgentId && task.assigneeAgentId !== creator && task.status !== "cancelled") {
      postAgent(
        task.threadId,
        task.assigneeAgentId,
        creator,
        "internal",
        [
          { type: "text", text: taskCompletedText(task, nameOf(task.assigneeAgentId)) },
          { type: "task_ref", taskId: task.id },
        ],
        viaRunId,
      );
    }
    scheduleReady(task.threadId, depth);
    if (!creator) return;
    if (task.status === "cancelled" && !notifyCancelled) return;

    const key = `${task.threadId}:${creator}`;
    let set = unreported.get(key);
    if (!set) unreported.set(key, (set = new Set()));
    set.add(task.id);

    const all = ctx.repos.tasks.listByThread(task.threadId);
    const open = all.filter((t) => t.createdByAgentId === creator && !SETTLED.includes(t.status));
    const problem = task.status === "failed" || task.status === "blocked";
    if (open.length > 0 && !problem) return;

    const reported = [...set].map((id) => all.find((t) => t.id === id)).filter((t): t is Task => !!t);
    unreported.delete(key);
    if (!reported.length) return;

    const thread = safe(() => ctx.repos.threads.get(task.threadId));
    const creatorAgent = agentById(creator);
    const text = batchSummaryText(reported, nameOf, open.length);
    if (!thread || !creatorAgent || !creatorAgent.enabled) {
      postSystem(task.threadId, text);
      return;
    }
    const msg = postSystem(task.threadId, text, creator, "internal");
    autoEnqueue(
      { threadId: task.threadId, agentId: creator, taskId: null, trigger: { kind: "agent_message", messageId: msg.id, fromAgentId: task.assigneeAgentId } },
      depth,
    );
  }

  /** every task of this round is settled and several members took part: one of them checks it fits together */
  function wrapUpWhenDone(threadId: ID, depth: number) {
    const b = budget(threadId);
    if (b.wrapUps >= 2 || activeRuns(threadId).some((r) => !closing.has(r.id))) return;
    const round = ctx.repos.tasks
      .listByThread(threadId)
      .filter((t) => t.updatedAt >= b.since && t.status !== "cancelled")
      .sort((x, y) => x.order - y.order);
    if (!round.some((t) => t.updatedAt > b.wrappedAt) || round.some((t) => !SETTLED.includes(t.status))) return;
    const open = round.filter((t) => t.status === "failed" || t.status === "blocked");
    const workers = [...new Set(round.map((t) => t.assigneeAgentId).filter((id): id is ID => !!id))];
    if (workers.length < 2 && !open.length) return;
    // the fix-up after the first check was done by one member and already reported
    if (b.wrapUps && !open.length) return;
    const stuck = new Set(open.map((t) => t.assigneeAgentId));
    const members = membersOf(threadOrThrow(threadId));
    const pick = workers.find((id) => members.includes(id) && !stuck.has(id)) ?? members.find((id) => !stuck.has(id)) ?? members[0];
    if (!pick) return;
    b.wrapUps++;
    b.wrappedAt = Date.now();
    const msg = postSystem(threadId, teamWrapUpText(round, nameOf), pick, "internal");
    autoEnqueue({ threadId, agentId: pick, taskId: null, trigger: { kind: "agent_message", messageId: msg.id } }, depth);
  }

  /** enabled members of a group chat; everybody when its members were all switched off or removed */
  function membersOf(thread: Thread): ID[] {
    const enabled = allAgents().filter((a) => a.enabled);
    const inside = thread.participantAgentIds.filter((id) => enabled.some((a) => a.id === id));
    return inside.length ? inside : enabled.map((a) => a.id);
  }

  function mentionedIn(text: string, pool: AgentProfile[]): ID[] {
    if (!text.includes("@")) return [];
    let rest = text;
    const ids: ID[] = [];
    // longest name first, so "@Claude 2" is not read as "@Claude"
    for (const a of [...pool].sort((x, y) => y.name.length - x.name.length)) {
      const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escapeRe(a.name)}(?![\\p{L}\\p{N}_])`, "giu");
      const next = rest.replace(re, "$1");
      if (next !== rest) ids.push(a.id);
      rest = next;
    }
    return ids;
  }

  /** "@Name …" written by a member wakes that member, like a notification in a group chat */
  function wakeMentioned(threadId: ID, fromAgentId: ID, text: string, messageId: ID | null, runId: ID | null) {
    const thread = safe(() => ctx.repos.threads.get(threadId));
    const depth = depthOf(runId) + 1;
    if (!thread || thread.mode !== "team" || depth > maxTalkHops()) return;
    const startedAt = (runId && safe(() => ctx.repos.runs.get(runId))?.startedAt) || 0;
    const tasks = ctx.repos.tasks.listByThread(threadId);
    const members = membersOf(thread).filter((id) => id !== fromAgentId);
    for (const id of mentionedIn(text, allAgents().filter((a) => members.includes(a.id)))) {
      // handed a task in the same breath: the task itself wakes them
      if (tasks.some((t) => t.createdByAgentId === fromAgentId && t.assigneeAgentId === id && t.createdAt >= startedAt)) continue;
      const req: RunRequest = { threadId, agentId: id, taskId: null, trigger: { kind: "agent_message", messageId, fromAgentId } };
      // only the user may interrupt somebody who is working
      if (activeRuns(threadId).some((r) => r.agentId === id && r.taskId)) waitingMentions.set(`${threadId}:${id}`, { req, depth });
      else autoEnqueue(req, depth);
    }
  }

  // ───────────── messaging ─────────────
  async function sendAgentMessage(input: AgentMessageInput, viaRunId: ID | null): Promise<{ message: Message; note: string }> {
    let thread = threadOrThrow(input.threadId);
    const text = String(input.text ?? "").trim();
    if (!text) throw new RpcError("invalid", "text is required");
    const from = agentById(input.fromAgentId);
    if (input.toAgentId) {
      const to = agentById(input.toAgentId);
      if (!to) throw new RpcError("not_found", `Agent ${input.toAgentId} not found`);
      if (to.id === input.fromAgentId) throw new RpcError("invalid", "You cannot message yourself.");
      thread = ensureParticipant(thread, to.id);
      const message = postAgent(thread.id, input.fromAgentId, to.id, input.visibility ?? "internal", [{ type: "text", text }], viaRunId);
      const run = autoEnqueue(
        { threadId: thread.id, agentId: to.id, taskId: null, trigger: { kind: "agent_message", messageId: message.id, fromAgentId: input.fromAgentId } },
        depthOf(viaRunId) + 1,
      );
      return { message, note: run ? `Delivered to ${to.name}; they will respond in their own run.` : `Delivered to ${to.name}, but auto-trigger limit reached so they were not woken.` };
    }
    const message = postAgent(thread.id, input.fromAgentId, null, "public", [{ type: "text", text }], viaRunId);
    if (!input.broadcast) return { message, note: "Posted to the user." };
    const woken: string[] = [];
    for (const id of thread.participantAgentIds) {
      if (id === input.fromAgentId) continue;
      const a = agentById(id);
      if (!a?.enabled) continue;
      const run = autoEnqueue(
        { threadId: thread.id, agentId: id, taskId: null, trigger: { kind: "agent_message", messageId: message.id, fromAgentId: input.fromAgentId } },
        depthOf(viaRunId) + 1,
      );
      if (run) woken.push(a.name);
    }
    void from;
    return { message, note: woken.length ? `Broadcast to the thread; woke ${woken.join(", ")}.` : "Broadcast to the thread (no teammates woken)." };
  }

  function updateTaskFromAgent(input: { threadId: ID; agentId: ID; runId: ID | null; taskId: ID; status: TaskStatus; result?: string }): Task {
    const task = ctx.repos.tasks.get(input.taskId);
    if (!task || task.threadId !== input.threadId) {
      const list = safe(() => ctx.repos.tasks.listByThread(input.threadId)) ?? [];
      throw new RpcError(
        "not_found",
        `Unknown task_id ${input.taskId}. Tasks in this thread: ${list.map((t) => `${t.id} "${t.title}" [${t.status}]`).join(", ") || "none"}`,
      );
    }
    const thread = threadOrThrow(input.threadId);
    if (thread.mode === "team" && task.assigneeAgentId === input.agentId && task.status === "todo" && !taskOfRun(input.runId) && input.status !== "cancelled") {
      throw new RpcError("invalid", `"${task.title}" has not started yet. It starts by itself after this conversation, and then you have all your tools. Just end your turn (or cancel it if you don't want it).`);
    }
    const allowed =
      thread.mode === "team" || task.assigneeAgentId === input.agentId || task.createdByAgentId === input.agentId || !task.assigneeAgentId;
    if (!allowed) {
      throw new RpcError("forbidden", `Only the assignee (${nameOf(task.assigneeAgentId)}), or the creator can update task "${task.title}".`);
    }
    const patch: Partial<Task> = { status: input.status };
    if (input.result != null && String(input.result).trim()) patch.result = String(input.result).trim();
    const updated = updateTask(task.id, patch);
    const run = input.runId ? safe(() => ctx.repos.runs.get(input.runId!)) : null;
    const isOwnTaskRun = !!run && run.taskId === task.id;
    if (updated.status === "cancelled" && !isOwnTaskRun) {
      for (const r of activeRuns(task.threadId)) if (r.taskId === task.id) engine.cancel(r.id);
    }
    if (SETTLED.includes(updated.status)) {
      // inside the task's own run, finishing is processed when the run ends (onRunFinished)
      if (!isOwnTaskRun) onTaskSettled(updated, input.runId, depthOf(input.runId) + 1, true);
    } else if (updated.status === "todo") {
      handled.delete(updated.id);
      if (!isOwnTaskRun) scheduleReady(updated.threadId, depthOf(input.runId) + 1);
    }
    return updated;
  }

  // ───────────── descriptions for list_* tools ─────────────
  function describeAgents(thread: Thread, selfId: ID): string {
    const runs = activeRuns(thread.id);
    const lines = allAgents()
      .filter((a) => a.enabled)
      .sort((a, b) => Number(thread.participantAgentIds.includes(b.id)) - Number(thread.participantAgentIds.includes(a.id)))
      .map((a) => {
        const run = runs.find((r) => r.agentId === a.id && ACTIVE_RUN.has(r.status));
        const tags: string[] = [a.role];
        if (a.id === selfId) tags.push("you");
        if (!thread.participantAgentIds.includes(a.id)) tags.push("not in thread");
        const state = run ? `busy${run.activity ? ` (${run.activity})` : ""}` : "idle";
        return `- ${a.name} [${tags.join(", ")}] ${state} — id ${a.id}${a.description ? ` — ${clip(a.description, 200)}` : ""}`;
      });
    return lines.join("\n") || "No agents configured.";
  }

  function describeTasks(thread: Thread): string {
    const tasks = ctx.repos.tasks.listByThread(thread.id).sort((a, b) => a.order - b.order);
    if (!tasks.length) return "No tasks in this thread yet.";
    return tasks
      .map((t) => {
        const deps = t.dependsOn.length ? ` depends_on: ${t.dependsOn.join(", ")}` : "";
        const res = t.result ? `\n    result: ${clip(t.result.replace(/\s+/g, " "), 400)}` : "";
        return `- ${t.id} [${t.status}] "${t.title}" → ${nameOf(t.assigneeAgentId)} (by ${nameOf(t.createdByAgentId)})${deps}${res}`;
      })
      .join("\n");
  }

  function postPublic(threadId: ID, agentId: ID, text: string, runId: ID | null): Message {
    const m = postAgent(threadId, agentId, null, "public", [{ type: "text", text }], runId);
    wakeMentioned(threadId, agentId, text, m.id, runId);
    return m;
  }

  // ───────────── TeamCoordinator ─────────────
  function routeUserMessage(thread: Thread, message: Message, mentionAgentIds: ID[]): ID[] {
    budgets.set(thread.id, { runs: 0, limitNotified: false, since: message.createdAt, wrapUps: 0, wrappedAt: 0 });
    const enabled = (id: ID) => !!agentById(id)?.enabled;
    const mentions = new Set<ID>((mentionAgentIds ?? []).filter(enabled));
    // also parse @Name in the text
    const text = message.parts
      .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    for (const id of mentionedIn(text, allAgents().filter((a) => a.enabled))) mentions.add(id);
    let out: ID[];
    if (thread.mode === "team" && (!mentions.size || /@(all|team|everyone|mọi người|cả nhóm|cả team)(?![\p{L}\p{N}_])/iu.test(text))) {
      out = membersOf(thread);
    } else if (mentions.size) {
      out = [...mentions];
      if (thread.mode === "team") out.reduce((t, id) => ensureParticipant(t, id), thread);
    } else {
      const first = thread.participantAgentIds.find(enabled);
      const def = settings()?.defaultAgentId;
      out = first ? [first] : def && enabled(def) ? [def] : [];
    }
    budget(thread.id).runs += out.length;
    return out;
  }

  function extraTools(thread: Thread, agent: AgentProfile, task?: Task | null): string[] {
    if (thread.mode === "team") {
      return ["list_tasks", "update_task", ...(task ? ["report_to_user"] : ["claim_task", "delegate_task"])];
    }
    if (agent.role === "orchestrator") return ["list_agents", "delegate_task", "message_agent", "list_tasks", "update_task"];
    return [];
  }

  function buildSystemPrompt(args: { thread: Thread; agent: AgentProfile; task: Task | null; project: Project; teammates: AgentProfile[] }): string {
    const { thread, agent, task, project } = args;
    const runs = activeRuns(thread.id);
    const seen = new Set<ID>();
    const roster: RosterEntry[] = [];
    const add = (a: AgentProfile) => {
      if (seen.has(a.id)) return;
      seen.add(a.id);
      const run = runs.find((r) => r.agentId === a.id && ACTIVE_RUN.has(r.status) && a.id !== agent.id);
      roster.push({
        agent: a,
        busy: !!run,
        activity: run?.activity,
        inThread: thread.participantAgentIds.includes(a.id) || a.id === agent.id,
        isSelf: a.id === agent.id,
      });
    };
    add(agent);
    for (const a of args.teammates ?? []) add(a);
    for (const id of thread.participantAgentIds) {
      const a = agentById(id);
      if (a) add(a);
    }
    const tools = extraTools(thread, agent, task);
    if (thread.mode !== "team" && tools.includes("delegate_task")) for (const a of allAgents()) if (a.enabled) add(a);

    const deps = task ? task.dependsOn.map((d) => safe(() => ctx.repos.tasks.get(d))).filter((t): t is Task => !!t) : [];
    const s = settings();
    return buildSystemPromptText({
      thread,
      agent,
      project,
      task,
      dependencyTasks: deps,
      roster,
      orchestrationTools: tools,
      customPersona: !!agent.systemPrompt?.trim() && !isStockPersona(agent),
      isCliAgent: isCliAgent(agent),
      env: envInfo(),
      locale: s?.locale === "en" ? "en" : "vi",
      taskCreatorName: task ? nameOf(task.createdByAgentId) : null,
    });
  }

  function buildHistory(args: { thread: Thread; agent: AgentProfile; messages: Message[]; task: Task | null; trigger: RunTrigger }): ProviderMessage[] {
    const { thread, agent, task, trigger } = args;
    const team = thread.mode === "team";
    markBoardSeen(thread.id, agent.id, task?.id);
    const names = new Map(allAgents().map((a) => [a.id, a.name]));
    const nm = (id: ID | null) => (id ? names.get(id) ?? "Agent" : "User");

    const visible = args.messages.filter((m) => {
      if (m.role === "agent" && m.agentId === agent.id && m.streaming) return false; // current run's own message
      if (m.visibility === "public") return true;
      if (m.agentId === agent.id || m.toAgentId === agent.id) return true;
      if (task && m.parts.some((p) => p.type === "task_ref" && p.taskId === task.id)) return true;
      return false;
    });

    // convert each message into a (role, blocks, cost) entry
    interface Entry {
      role: "user" | "assistant";
      blocks: ProviderBlock[];
      cost: number;
    }
    const recentStart = Math.max(0, visible.length - IMAGE_RECENT_MESSAGES);
    const entries: Entry[] = [];
    visible.forEach((m, idx) => {
      const own = m.role === "agent" && m.agentId === agent.id;
      const blocks = renderMessage(m, own, nm, agent.id, idx >= recentStart);
      if (!blocks.length) return;
      entries.push({ role: own ? "assistant" : "user", blocks, cost: blocks.reduce((n, b) => n + blockCost(b), 0) });
    });

    // trim to budget: keep the first user entry + as many recent entries as fit
    let kept = entries;
    const total = entries.reduce((n, e) => n + e.cost, 0);
    if (total > HISTORY_BUDGET) {
      const firstUserIdx = entries.findIndex((e) => e.role === "user");
      const first = firstUserIdx >= 0 ? entries[firstUserIdx] : null;
      let used = first ? Math.min(first.cost, 20_000) : 0;
      const tail: Entry[] = [];
      for (let i = entries.length - 1; i >= 0; i--) {
        if (i === firstUserIdx) break;
        if (used + entries[i].cost > HISTORY_BUDGET && tail.length > 0) break;
        used += entries[i].cost;
        tail.unshift(entries[i]);
        if (used > HISTORY_BUDGET) break;
      }
      const omitted = entries.length - tail.length - (first ? 1 : 0);
      kept = [];
      if (first && !tail.includes(first)) {
        kept.push({ role: "user", blocks: first.blocks.map((b) => (b.type === "text" ? { type: "text", text: clip(b.text, 20_000) } : b)), cost: 0 });
      }
      if (omitted > 0) kept.push({ role: "user", blocks: [{ type: "text", text: `[HipIDE]: …${omitted} earlier message(s) omitted to save context…` }], cost: 0 });
      kept.push(...tail);
    }

    // trailing turn for the trigger
    const tail: string[] = [];
    if (task && (trigger.kind === "task" || trigger.kind === "resume" || !trigger.kind)) {
      const deps = task.dependsOn.map((d) => safe(() => ctx.repos.tasks.get(d))).filter((t): t is Task => !!t);
      tail.push(taskTurnText(task, deps, nameOf(task.createdByAgentId), isCliAgent(agent)));
    } else if (trigger.kind === "agent_message" && trigger.fromAgentId) {
      const last = kept[kept.length - 1];
      if (!last || last.role === "assistant") tail.push(agentMessageTurnHint(nm(trigger.fromAgentId)));
    } else if (task) {
      tail.push(`[HipIDE]: Continue your task "${task.title}" (id ${task.id}).`);
    }
    if (team) {
      const mine = task ? [] : (safe(() => ctx.repos.tasks.listByThread(thread.id)) ?? []).filter((t) => t.assigneeAgentId === agent.id && t.status === "in_progress");
      tail.unshift(boardText(describeTasks(thread), mine));
    }
    if (tail.length) kept.push({ role: "user", blocks: [{ type: "text", text: tail.join("\n\n") }], cost: 0 });

    // merge consecutive same roles, start with user, end with user
    const out: ProviderMessage[] = [];
    for (const e of kept) {
      const prev = out[out.length - 1];
      if (prev && prev.role === e.role) prev.content.push(...e.blocks);
      else out.push({ role: e.role, content: [...e.blocks] });
    }
    if (!out.length || out[0].role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "[HipIDE]: (conversation start)" }] });
    if (out[out.length - 1].role !== "user") out.push({ role: "user", content: [{ type: "text", text: "[HipIDE]: Continue." }] });
    for (const m of out) m.content = mergeTextBlocks(m.content);
    return out;
  }

  function renderMessage(m: Message, own: boolean, nm: (id: ID | null) => string, selfId: ID, allowImages: boolean): ProviderBlock[] {
    const blocks: ProviderBlock[] = [];
    let text = "";
    const toolNotes: string[] = [];
    const extras: ProviderBlock[] = [];
    for (const p of m.parts) {
      switch (p.type) {
        case "text":
          text += (text ? "\n\n" : "") + p.text;
          break;
        case "thinking":
          break;
        case "tool_call":
          toolNotes.push(summarizeToolCall(p));
          break;
        case "diff":
          toolNotes.push(`• edited ${p.path}${p.added != null ? ` (+${p.added} −${p.removed ?? 0})` : ""}`);
          break;
        case "task_ref": {
          const t = safe(() => ctx.repos.tasks.get(p.taskId));
          if (t) toolNotes.push(`• task ${t.id} "${t.title}" → ${nm(t.assigneeAgentId)} [${t.status}]`);
          break;
        }
        case "link":
          extras.push({ type: "text", text: renderLink(p) });
          break;
        case "attachment":
          extras.push(...renderAttachment(p, allowImages));
          break;
        case "image":
          extras.push({ type: "text", text: `[image: ${p.alt ?? p.url}]` });
          break;
      }
    }
    let body = text.trim();
    if (toolNotes.length) body += (body ? "\n\n" : "") + (own ? "(my actions)\n" : "(actions)\n") + toolNotes.slice(-40).join("\n");
    if (m.streaming && !own) body += "\n(…still writing)";
    if (!body && !extras.length) return [];

    if (own) {
      const prefix = m.toAgentId ? `(private message to ${nm(m.toAgentId)}) ` : "";
      if (body) blocks.push({ type: "text", text: prefix + body });
      blocks.push(...extras.filter((b) => b.type === "text"));
      return blocks;
    }
    let label: string;
    if (m.role === "user") label = "[User]";
    else if (m.role === "system") label = "[HipIDE]";
    else label = `[${nm(m.agentId)}${m.toAgentId ? (m.toAgentId === selfId ? " → you" : ` → ${nm(m.toAgentId)}`) : ""}]`;
    const head = body.startsWith("[HipIDE]") ? body : `${label}: ${body}`;
    blocks.push({ type: "text", text: head });
    blocks.push(...extras);
    return blocks;
  }

  function renderAttachment(p: Extract<ContentPart, { type: "attachment" }>, allowImages: boolean): ProviderBlock[] {
    const isImage = /^image\//i.test(p.mime || "");
    if (isImage && !allowImages) {
      return [{ type: "text", text: `[Attached image: ${p.name} – from earlier in the conversation, omitted to save context]` }];
    }
    try {
      return attachmentToBlocks(ctx, p).map((b) => (b.type === "text" ? { type: "text" as const, text: clip(b.text, MAX_TEXT_ATTACHMENT_CHARS) } : b));
    } catch (e) {
      return [{ type: "text", text: `[Attachment: ${p.name} – could not read file: ${(e as Error).message}]` }];
    }
  }

  function onRunFinished(outcome: RunOutcome) {
    closing.add(outcome.run.id);
    try {
      const { run } = outcome;
      const depth = depthOf(run.id);
      const team = safe(() => ctx.repos.threads.get(run.threadId))?.mode === "team";
      const waiting = run.taskId ? waitingMentions.get(`${run.threadId}:${run.agentId}`) : undefined;
      if (waiting) {
        waitingMentions.delete(`${run.threadId}:${run.agentId}`);
        if (run.status !== "cancelled") autoEnqueue(waiting.req, waiting.depth);
      }
      if (team && run.status === "done") wakeMentioned(run.threadId, run.agentId, outcome.finalText, outcome.messageId, run.id);
      if (team && run.status === "cancelled" && !run.taskId) {
        // stopped while talking: what they had just put on the board must not start later
        for (const t of ctx.repos.tasks.listByThread(run.threadId)) {
          if (t.status === "todo" && t.createdByAgentId === run.agentId && t.createdAt >= run.startedAt) updateTask(t.id, { status: "cancelled" });
        }
      }
      if (run.taskId) {
        let task = safe(() => ctx.repos.tasks.get(run.taskId!));
        if (task) {
          if (!SETTLED.includes(task.status)) {
            const status: TaskStatus = run.status === "done" ? "done" : run.status === "cancelled" ? "cancelled" : "failed";
            const result =
              task.result?.trim() ||
              (outcome.finalText?.trim() ? clip(outcome.finalText.trim(), 8000) : run.error ? `Run error: ${run.error}` : undefined);
            task = updateTask(task.id, { status, ...(result ? { result } : {}) });
          } else if (!task.result?.trim() && outcome.finalText?.trim()) {
            task = updateTask(task.id, { result: clip(outcome.finalText.trim(), 8000) });
          }
          if (run.status === "cancelled") {
            // stopped by the user: don't cascade to dependents or wake the delegator
            handled.add(task.id);
          } else if (SETTLED.includes(task.status)) onTaskSettled(task, run.id, depth + 1, false);
          else scheduleReady(task.threadId, depth + 1);
        }
      }
      // the agent may now be free to take its next queued task
      if (run.status !== "cancelled") {
        scheduleReady(run.threadId, depth + 1);
        if (team) wrapUpWhenDone(run.threadId, depth + 1);
      }
    } catch (e) {
      ctx.log.error("team: onRunFinished failed", e);
    } finally {
      closing.delete(outcome.run.id);
    }
  }

  // react to task changes made elsewhere (UI board, RPC) – e.g. a dependency marked done
  try {
    ctx.bus.on("task.updated", (t) => {
      if (t && t.status === "done") scheduleSoon(t.threadId);
    });
  } catch {
    /* bus without in-process listeners */
  }

  const coordinator: TeamInternal = {
    ctx,
    engine,
    routeUserMessage,
    buildSystemPrompt,
    extraTools,
    buildHistory,
    onRunFinished,
    async delegateTask(input) {
      const { task } = await delegate(input, null);
      return { taskId: task.id };
    },
    async messageAgent(input) {
      const { message } = await sendAgentMessage(input, null);
      return { messageId: message.id };
    },
    threadOrThrow,
    resolveAgent,
    delegate,
    claim,
    staleBoard,
    sendAgentMessage,
    updateTaskFromAgent,
    describeAgents,
    describeTasks,
    postPublic,
  };

  registerTeamTools(ctx, coordinator);
  return coordinator;
}

// ───────────── pure helpers ─────────────

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function num(v: unknown, d: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : d;
}

function matchUnique<T>(arr: T[], pred: (t: T) => boolean): T | undefined {
  const m = arr.filter(pred);
  return m.length === 1 ? m[0] : undefined;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attr(s: string): string {
  return String(s ?? "").replace(/"/g, "&quot;").replace(/[\r\n]+/g, " ");
}

function blockCost(b: ProviderBlock): number {
  switch (b.type) {
    case "text":
      return b.text.length;
    case "image":
      return IMAGE_COST;
    default:
      return 500;
  }
}

function mergeTextBlocks(blocks: ProviderBlock[]): ProviderBlock[] {
  const out: ProviderBlock[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (b.type === "text" && prev?.type === "text") prev.text += "\n\n" + b.text;
    else out.push(b.type === "text" ? { type: "text", text: b.text } : b);
  }
  return out.filter((b) => b.type !== "text" || b.text.trim().length > 0);
}

function renderLink(p: Extract<ContentPart, { type: "link" }>): string {
  const a = `url="${attr(p.url)}"${p.title ? ` title="${attr(p.title)}"` : ""}${p.via ? ` via="${attr(p.via)}"` : ""}`;
  if (p.error) return `<link ${a} error="${attr(p.error)}">(could not fetch this link)</link>`;
  if (!p.preview) return `<link ${a}>(not fetched – use read_link to open it)</link>`;
  return `<link ${a}>\n${p.preview}\n</link>`;
}

function summarizeToolCall(p: Extract<ContentPart, { type: "tool_call" }>): string {
  const input = (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>;
  const keys = ["path", "file_path", "command", "pattern", "url", "query", "agent", "title", "task_id", "status", "text"];
  const args: string[] = [];
  for (const k of keys) {
    const v = input[k];
    if (v == null || v === "") continue;
    args.push(`${k}=${clip(String(typeof v === "string" ? v : JSON.stringify(v)).replace(/\s+/g, " "), 100)}`);
    if (args.length >= 2) break;
  }
  const name = p.tool.replace(/^mcp__hipide__/, "");
  let res = "";
  if (p.status === "error" || p.isError) res = ` → error: ${clip((p.output ?? "").replace(/\s+/g, " ").trim(), 200)}`;
  else if (p.status === "denied") res = " → denied by user";
  else if (p.status === "done") {
    const out = (p.output ?? "").trim();
    if (/^(bash|shell|Bash|exec_command|run_shell_command)$/.test(name) && out) res = ` → ${clip(out.slice(-300).replace(/\s+/g, " "), 300)}`;
    else res = " → ok";
  } else res = ` → ${p.status}`;
  return `• ${name}(${args.join(", ")})${res}`;
}

let cachedEnv: { platform: string; shell: string } | null = null;
function envInfo(): { platform: string; shell: string; date: string } {
  if (!cachedEnv) {
    const plat = process.platform;
    let shell: string;
    if (plat === "win32") {
      const gitBash = ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].some((p) => {
        try {
          return fs.existsSync(p);
        } catch {
          return false;
        }
      });
      shell = gitBash ? "Git Bash (POSIX syntax; Windows paths like C:/...)" : "PowerShell";
    } else shell = process.env.SHELL ? path.basename(process.env.SHELL) : "sh";
    const platform = plat === "win32" ? "Windows" : plat === "darwin" ? "macOS" : plat === "linux" ? "Linux" : plat;
    cachedEnv = { platform, shell };
  }
  const d = new Date();
  return { ...cachedEnv, date: `${d.toISOString().slice(0, 10)} (${d.toLocaleDateString("en-US", { weekday: "long" })})` };
}
