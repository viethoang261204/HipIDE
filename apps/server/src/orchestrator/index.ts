/**
 * Orchestrator: wires the run engine, the approval manager and the team coordinator,
 * and registers the chat / tasks / runs RPC methods.
 */
import type { ContentPart, ID, Message, RpcParams, Task, Thread } from "@hipide/shared";
import { RpcError, type AppContext, type Orchestrator } from "../core/context.ts";
import type { TeamCoordinator } from "./types.ts";
import { createTeamCoordinator } from "./team.ts";
import { createRunEngine, type RunEngineImpl } from "./engine.ts";
import { createApprovalManager } from "./approvals.ts";
import { collectLinks, resolveLinkPart } from "./links.ts";

export { attachmentToBlocks, linkPartToText, extractUrls } from "./links.ts";

export interface OrchestratorImpl extends Orchestrator {
  engine: RunEngineImpl;
  coordinator: TeamCoordinator;
}

const NEW_CHAT_TITLES = new Set(["new chat", "new thread", "untitled", ""]);

function autoTitle(text: string): string {
  const clean = text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[`*_#>\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  const words = clean.split(" ").slice(0, 6).join(" ");
  const t = words.length > 60 ? words.slice(0, 57).trimEnd() + "…" : words;
  return clean.split(" ").length > 6 && !t.endsWith("…") ? t + "…" : t;
}

export function createOrchestrator(ctx: AppContext): Orchestrator {
  let engine!: RunEngineImpl;
  const approvals = createApprovalManager(ctx, {
    onChange: (threadId, runId) => engine?.onApprovalsChanged(threadId, runId),
  });
  let coordinator: TeamCoordinator | null = null;
  engine = createRunEngine(ctx, {
    approvals,
    getCoordinator: () => {
      if (!coordinator) throw new Error("Team coordinator not initialised");
      return coordinator;
    },
  });
  coordinator = createTeamCoordinator(ctx, engine);
  const coord = coordinator;

  const emitSafe = <F extends () => void>(fn: F) => {
    try {
      fn();
    } catch (e) {
      ctx.log.warn("emit failed", e);
    }
  };

  function requireThread(id: ID): Thread {
    const t = ctx.repos.threads.get(id);
    if (!t) throw new RpcError("not_found", "Thread not found");
    return t;
  }

  function depsDone(task: Task): boolean {
    if (!task.dependsOn?.length) return true;
    return task.dependsOn.every((id) => {
      const d = ctx.repos.tasks.get(id);
      return !d || d.status === "done";
    });
  }

  function maybeEnqueueTask(task: Task) {
    if (!task.assigneeAgentId || task.status !== "todo" || !depsDone(task)) return;
    const busy = engine.activeRuns(task.threadId).some((r) => r.taskId === task.id);
    if (busy) return;
    try {
      engine.enqueue({ threadId: task.threadId, agentId: task.assigneeAgentId, taskId: task.id, trigger: { kind: "task" } });
    } catch (e) {
      ctx.log.warn("enqueue task run failed", e);
    }
  }

  /**
   * User-created tasks (createdByAgentId = null) are scheduled here; agent-created ones by the team
   * coordinator. When a task finishes, start any user task in the same thread that was waiting on it.
   */
  const pendingSchedules = new Map<ID, NodeJS.Timeout>();
  function scheduleUserTasks(threadId: ID) {
    if (pendingSchedules.has(threadId)) return;
    pendingSchedules.set(
      threadId,
      setTimeout(() => {
        pendingSchedules.delete(threadId);
        try {
          for (const t of ctx.repos.tasks.listByThread(threadId)) {
            if (t.createdByAgentId === null && t.status === "todo" && t.assigneeAgentId) maybeEnqueueTask(t);
          }
        } catch (e) {
          ctx.log.warn("schedule user tasks failed", e);
        }
      }, 60),
    );
  }
  try {
    ctx.bus.on("task.updated", (t) => {
      if (t && (t.status === "done" || t.status === "todo")) scheduleUserTasks(t.threadId);
    });
  } catch {
    /* bus without in-process listeners */
  }

  /** @Name mentions in text → participant agent ids */
  function mentionsFromText(thread: Thread, text: string): ID[] {
    if (!text.includes("@")) return [];
    const lower = text.toLowerCase();
    const ids: ID[] = [];
    const pool = thread.participantAgentIds.length ? thread.participantAgentIds : ctx.repos.agents.list().map((a) => a.id);
    for (const id of pool) {
      const a = ctx.repos.agents.get(id);
      if (!a) continue;
      const n = a.name.toLowerCase();
      if (lower.includes("@" + n) || lower.includes("@" + n.replace(/\s+/g, ""))) ids.push(id);
    }
    return ids;
  }

  function routeAndEnqueue(thread: Thread, message: Message, mentionAgentIds: ID[]) {
    let agentIds: ID[] = [];
    try {
      agentIds = coord.routeUserMessage(thread, message, mentionAgentIds);
    } catch (e) {
      ctx.log.warn("routeUserMessage failed", e);
    }
    if (!agentIds.length) {
      // fallback: lead, first participant, default agent, first enabled agent
      const settings = ctx.repos.settings.get();
      const candidate =
        thread.leadAgentId ??
        thread.participantAgentIds[0] ??
        settings.defaultAgentId ??
        ctx.repos.agents.list().find((a) => a.enabled)?.id ??
        null;
      if (candidate) agentIds = [candidate];
    }
    if (!agentIds.length) {
      const m = ctx.repos.messages.create({
        threadId: thread.id,
        role: "system",
        agentId: null,
        toAgentId: null,
        visibility: "public",
        parts: [{ type: "text", text: "⚠️ Chưa có ai để trả lời. Thêm tài khoản AI trong Settings → Accounts, mỗi tài khoản là một thành viên. (No AI account yet.)" }],
        streaming: false,
        runId: null,
        replyToId: message.id,
      });
      emitSafe(() => ctx.bus.emit("message.created", m));
      return;
    }
    for (const agentId of [...new Set(agentIds)]) {
      try {
        engine.enqueue({ threadId: thread.id, agentId, taskId: null, trigger: { kind: "user", messageId: message.id } });
      } catch (e) {
        ctx.log.warn("enqueue failed", e);
      }
    }
  }

  async function sendUserMessage(params: RpcParams<"chat.send">): Promise<{ messageId: ID }> {
    let thread = requireThread(params.threadId);
    const text = (params.text ?? "").trim();
    const parts: ContentPart[] = [];
    if (text) parts.push({ type: "text", text });
    for (const attId of params.attachmentIds ?? []) {
      const att = ctx.repos.attachments.get(attId);
      if (att) parts.push({ type: "attachment", attachmentId: att.id, name: att.name, mime: att.mime, size: att.size });
    }
    const urls = collectLinks(text, params.links ?? []);
    const linkIndexes: number[] = [];
    for (const url of urls) {
      linkIndexes.push(parts.length);
      parts.push({ type: "link", url });
    }
    if (!parts.length) throw new RpcError("bad_request", "Message is empty");

    let message = ctx.repos.messages.create({
      threadId: thread.id,
      role: "user",
      agentId: null,
      toAgentId: null,
      visibility: "public",
      parts,
      streaming: false,
      runId: null,
      replyToId: null,
    });
    emitSafe(() => ctx.bus.emit("message.created", message));

    // auto-title + bump updatedAt
    try {
      const patch: Partial<Thread> = { updatedAt: Date.now() };
      if (NEW_CHAT_TITLES.has(thread.title.trim().toLowerCase())) {
        let title = autoTitle(text);
        const firstAtt = parts.find((x) => x.type === "attachment");
        if (!title && firstAtt && firstAtt.type === "attachment") title = firstAtt.name;
        if (!title && urls[0]) title = new URL(urls[0]).hostname;
        if (title) patch.title = title;
      }
      thread = ctx.repos.threads.update(thread.id, patch);
      emitSafe(() => ctx.bus.emit("thread.updated", thread));
    } catch (e) {
      ctx.log.warn("thread title update failed", e);
    }

    const mentions = [...new Set([...(params.mentionAgentIds ?? []), ...mentionsFromText(thread, text)])];

    const proceed = async () => {
      if (urls.length) {
        const resolved = await Promise.all(urls.map((u) => resolveLinkPart(ctx, u)));
        const newParts = [...message.parts];
        resolved.forEach((p, i) => {
          newParts[linkIndexes[i]!] = p;
        });
        try {
          message = ctx.repos.messages.update(message.id, { parts: newParts });
        } catch (e) {
          ctx.log.warn("persist resolved links failed", e);
          message = { ...message, parts: newParts };
        }
        emitSafe(() => ctx.bus.emit("message.updated", message));
      }
      const fresh = ctx.repos.threads.get(thread.id) ?? thread;
      routeAndEnqueue(fresh, message, mentions);
    };

    if (urls.length) {
      void proceed().catch((e) => ctx.log.error("chat.send post-processing failed", e));
    } else {
      await proceed();
    }
    return { messageId: message.id };
  }

  async function stop(threadId: ID, runId?: ID) {
    if (runId) {
      engine.cancel(runId);
      approvals.denyRun(runId);
    } else {
      engine.cancelThread(threadId);
      approvals.denyThread(threadId);
      // work the members had lined up must not start by itself after the next message
      for (const t of ctx.repos.tasks.listByThread(threadId)) {
        if (t.status !== "todo" || !t.createdByAgentId) continue;
        const cancelled = ctx.repos.tasks.update(t.id, { status: "cancelled" });
        emitSafe(() => ctx.bus.emit("task.updated", cancelled));
      }
    }
    engine.refreshThreadStatus(threadId);
  }

  const orchestrator: OrchestratorImpl = {
    engine,
    coordinator: coord,
    sendUserMessage,
    stop,
    requestApproval: (req) => approvals.request(req),
    delegateTask: (input) => coord.delegateTask(input),
    messageAgent: (input) => coord.messageAgent(input),
  };

  // ───────────── RPC ─────────────
  ctx.rpc.register("chat.send", (p) => sendUserMessage(p));
  ctx.rpc.register("chat.stop", async (p) => {
    requireThread(p.threadId);
    await stop(p.threadId, p.runId);
    return { ok: true as const };
  });
  ctx.rpc.register("chat.approve", (p) => {
    if (!["allow", "deny", "allow-always"].includes(p.decision)) throw new RpcError("bad_request", "Invalid decision");
    const ok = approvals.resolve(p.approvalId, p.decision);
    if (!ok) throw new RpcError("not_found", "This approval request is no longer pending");
    return { ok: true as const };
  });
  ctx.rpc.register("chat.approvals", (p) => approvals.list(p?.threadId));

  ctx.rpc.register("tasks.list", (p) => {
    requireThread(p.threadId);
    return ctx.repos.tasks.listByThread(p.threadId).sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  });
  ctx.rpc.register("tasks.create", (p) => {
    requireThread(p.threadId);
    const title = (p.title ?? "").trim();
    if (!title) throw new RpcError("bad_request", "Task title is required");
    if (p.assigneeAgentId && !ctx.repos.agents.get(p.assigneeAgentId)) throw new RpcError("not_found", "Assignee agent not found");
    const existing = ctx.repos.tasks.listByThread(p.threadId);
    const order = existing.reduce((m, t) => Math.max(m, t.order), -1) + 1;
    const task = ctx.repos.tasks.create({
      threadId: p.threadId,
      parentTaskId: null,
      title,
      description: p.description ?? "",
      assigneeAgentId: p.assigneeAgentId ?? null,
      createdByAgentId: null,
      status: "todo",
      dependsOn: p.dependsOn ?? [],
      order,
    });
    emitSafe(() => ctx.bus.emit("task.updated", task));
    maybeEnqueueTask(task);
    return task;
  });
  ctx.rpc.register("tasks.update", (p) => {
    const before = ctx.repos.tasks.get(p.id);
    if (!before) throw new RpcError("not_found", "Task not found");
    if (p.patch.assigneeAgentId && !ctx.repos.agents.get(p.patch.assigneeAgentId)) throw new RpcError("not_found", "Assignee agent not found");
    const task = ctx.repos.tasks.update(p.id, p.patch);
    emitSafe(() => ctx.bus.emit("task.updated", task));
    // cancelling a task stops its run
    if ((task.status === "cancelled" || task.status === "failed") && before.status !== task.status) {
      for (const r of engine.activeRuns(task.threadId)) if (r.taskId === task.id) engine.cancel(r.id);
    }
    const assigneeChanged = (p.patch.assigneeAgentId ?? null) !== null && p.patch.assigneeAgentId !== before.assigneeAgentId;
    const reopened = p.patch.status === "todo" && before.status !== "todo";
    if (assigneeChanged || reopened) maybeEnqueueTask(task);
    return task;
  });
  ctx.rpc.register("runs.list", (p) => {
    if (p?.activeOnly) {
      // in-memory view is authoritative for live runs
      return engine.activeRuns(p.threadId);
    }
    return ctx.repos.runs.list({ threadId: p?.threadId, activeOnly: false });
  });

  return orchestrator;
}
