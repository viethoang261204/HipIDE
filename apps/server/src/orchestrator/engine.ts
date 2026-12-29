/**
 * RunEngine – schedules and executes agent runs.
 *
 *  - global concurrency cap (settings.maxParallelRuns, default 20)
 *  - at most one active run per (thread, agent); extra triggers are coalesced into one follow-up run
 *  - model providers: HipIDE tool loop (approvals, parallel tool execution, streaming tool output)
 *  - agent providers (CLI): one provider.run with session resume, host MCP bridge and approvals
 *  - live streaming to the UI via message.created / message.updated / message.delta / run.updated
 */
import type {
  AgentProfile,
  AgentRun,
  ContentPart,
  ID,
  Message,
  Project,
  RunStatus,
  Task,
  Thread,
  ThreadStatus,
  ToolCallStatus,
  Usage,
} from "@hipide/shared";
import { PLAN_DENIED, effectivePolicy, judge, planModePrompt, type ToolCallInfo, type Verdict } from "./policy.ts";
import type { AppContext } from "../core/context.ts";
import type { AccountWithSecret, Provider, ProviderBlock, ProviderEvent, ProviderMessage, RunInput } from "../providers/types.ts";
import type { Tool, ToolSpec } from "../tools/types.ts";
import type { RunEngine, RunRequest, RunTrigger, TeamCoordinator } from "./types.ts";
import type { ApprovalManager } from "./approvals.ts";

const MAX_STEPS = 150;
const STORED_OUTPUT_MAX = 30_000;
const MODEL_OUTPUT_MAX = 60_000;
const PERSIST_MS = 300;
const DELTA_FLUSH_MS = 40;
const ACTIVITY_MS = 400;
const HISTORY_LIMIT = 1000;
/** after cancellation, how long we wait for a provider / tool to wind down before abandoning it */
const ABORT_GRACE_MS = 8_000;

export const HOST_MCP_CATEGORIES = new Set(["orchestration", "web", "connector"]);

type ToolCallPart = Extract<ContentPart, { type: "tool_call" }>;

/** tool steps in a group chat turn; real work has its own run */
const TALK_STEPS = 10;

/** group chat: members keep talking in the "chat" lane while their task runs in the "work" lane */
type Lane = "chat" | "work";

interface QueueEntry {
  run: AgentRun;
  req: RunRequest;
  lane: Lane;
}

interface ActiveEntry {
  run: AgentRun;
  req: RunRequest;
  lane: Lane;
  abort: AbortController;
}

export interface EngineOptions {
  getCoordinator: () => TeamCoordinator;
  approvals: ApprovalManager;
}

export interface RunEngineImpl extends RunEngine {
  /** recompute + emit thread status (idle / running / waiting-approval) */
  refreshThreadStatus(threadId: ID): void;
  /** called by approvals manager when pending approvals change */
  onApprovalsChanged(threadId: ID, runId: ID): void;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n…[${s.length - max} chars truncated]…\n${s.slice(s.length - tail)}`;
}

/**
 * Resolve with `p`, or – once `signal` aborts – after a grace period even if `p` never settles,
 * so a provider/tool that ignores the AbortSignal cannot wedge a run slot forever.
 */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal, onAbandon: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const done = () => {
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled || timer) return;
      timer = setTimeout(() => {
        if (settled) return;
        done();
        resolve(onAbandon());
      }, ABORT_GRACE_MS);
    };
    p.then(
      (v) => {
        if (settled) return;
        done();
        resolve(v);
      },
      (e) => {
        if (settled) return;
        done();
        reject(e);
      },
    );
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

function addUsage(a: Usage | undefined, b: Usage): Usage {
  const out: Usage = {
    inputTokens: (a?.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b.outputTokens ?? 0),
  };
  if (a?.cachedTokens || b.cachedTokens) out.cachedTokens = (a?.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  if (a?.costUsd != null || b.costUsd != null) out.costUsd = (a?.costUsd ?? 0) + (b.costUsd ?? 0);
  return out;
}

function toSpec(t: Tool): ToolSpec {
  return {
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    readOnly: t.readOnly,
    category: t.category,
  };
}

function summarizeCall(tool: Tool | undefined, name: string, input: unknown): string {
  try {
    const s = tool?.summarize?.(input);
    if (s) return s;
  } catch {
    /* ignore */
  }
  let json = "";
  try {
    json = JSON.stringify(input);
  } catch {
    json = String(input);
  }
  return `${name} ${json.length > 200 ? json.slice(0, 200) + "…" : json}`;
}

// ───────────────────────── Message streaming helper ─────────────────────────

class MessageStream {
  msg: Message;
  private pendingDeltas = new Map<number, { kind: "text" | "thinking" | "tool_output"; text: string }>();
  private deltaTimer: NodeJS.Timeout | null = null;
  private persistTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private ctx: AppContext, msg: Message) {
    this.msg = msg;
  }

  private safeEmit(fn: () => void) {
    try {
      fn();
    } catch (e) {
      this.ctx.log.warn("event emit failed", e);
    }
  }

  /** append streamed text/thinking; creates a new part when the kind changes */
  appendText(kind: "text" | "thinking", text: string) {
    if (!text) return;
    const parts = this.msg.parts;
    const lastIdx = parts.length - 1;
    const last = parts[lastIdx];
    const pend = this.pendingDeltas.get(lastIdx);
    if (last && last.type === kind && (!pend || pend.kind === kind)) {
      if (pend) pend.text += text;
      else this.pendingDeltas.set(lastIdx, { kind, text });
      this.scheduleDeltaFlush();
      return;
    }
    this.flushDeltas();
    parts.push({ type: kind, text });
    this.emitUpdated();
  }

  /** stream tool output into a tool_call part (capped at STORED_OUTPUT_MAX) */
  appendToolOutput(index: number, chunk: string) {
    if (!chunk) return;
    const part = this.msg.parts[index];
    if (!part || part.type !== "tool_call") return;
    const pend = this.pendingDeltas.get(index);
    const current = (part.output?.length ?? 0) + (pend?.text.length ?? 0);
    if (current >= STORED_OUTPUT_MAX) return;
    const piece = chunk.slice(0, STORED_OUTPUT_MAX - current);
    if (pend) pend.text += piece;
    else this.pendingDeltas.set(index, { kind: "tool_output", text: piece });
    this.scheduleDeltaFlush(120);
  }

  addPart(part: ContentPart): number {
    this.flushDeltas();
    this.msg.parts.push(part);
    this.emitUpdated();
    return this.msg.parts.length - 1;
  }

  updateToolPart(index: number, patch: Partial<ToolCallPart>) {
    this.flushDeltas();
    const part = this.msg.parts[index];
    if (!part || part.type !== "tool_call") return;
    Object.assign(part, patch);
    if (part.output != null && part.output.length > STORED_OUTPUT_MAX) part.output = truncate(part.output, STORED_OUTPUT_MAX);
    this.emitUpdated();
  }

  findToolPart(callId: string): number {
    return this.msg.parts.findIndex((p) => p.type === "tool_call" && p.callId === callId);
  }

  setUsage(u: Usage) {
    this.msg.usage = addUsage(this.msg.usage, u);
    this.emitUpdated();
  }

  private scheduleDeltaFlush(ms = DELTA_FLUSH_MS) {
    if (this.deltaTimer || this.closed) return;
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = null;
      this.flushDeltas();
    }, ms);
  }

  flushDeltas() {
    if (this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    if (!this.pendingDeltas.size) return;
    const entries = [...this.pendingDeltas.entries()];
    this.pendingDeltas.clear();
    for (const [partIndex, { kind, text }] of entries) {
      const part = this.msg.parts[partIndex];
      if (!part) continue;
      if (kind === "tool_output") {
        if (part.type !== "tool_call") continue;
        part.output = (part.output ?? "") + text;
      } else {
        if (part.type !== kind) continue;
        part.text += text;
      }
      this.safeEmit(() =>
        this.ctx.bus.emit("message.delta", { threadId: this.msg.threadId, messageId: this.msg.id, partIndex, kind, delta: text }),
      );
    }
    this.schedulePersist();
  }

  emitUpdated() {
    this.flushDeltas();
    this.safeEmit(() => this.ctx.bus.emit("message.updated", { ...this.msg, parts: [...this.msg.parts] }));
    this.schedulePersist();
  }

  private schedulePersist() {
    if (this.persistTimer || this.closed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist();
    }, PERSIST_MS);
  }

  persist() {
    try {
      this.msg = {
        ...this.ctx.repos.messages.update(this.msg.id, {
          parts: this.msg.parts,
          streaming: this.msg.streaming,
          usage: this.msg.usage,
        }),
        parts: this.msg.parts,
      };
    } catch (e) {
      this.ctx.log.warn("persist message failed", e);
    }
  }

  /** final flush: streaming=false, persist, emit */
  close() {
    this.flushDeltas();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.closed = true;
    this.msg.streaming = false;
    this.persist();
    this.safeEmit(() => this.ctx.bus.emit("message.updated", { ...this.msg, parts: [...this.msg.parts] }));
  }

  textOf(): string {
    this.flushDeltas();
    return this.msg.parts
      .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .filter((t) => !t.startsWith("⚠️"))
      .join("\n")
      .trim();
  }
}

/** Codex sometimes sends the same short answer twice (as a progress note and as the final answer) */
function dropRepeat(text: string): string {
  const t = text.trim();
  const half = t.slice(0, Math.floor(t.length / 2)).trimEnd();
  return half && /^\s*\n/.test(t.slice(half.length)) && t.slice(half.length).trim() === half ? half : text;
}

// ───────────────────────── Engine ─────────────────────────

export function createRunEngine(ctx: AppContext, opts: EngineOptions): RunEngineImpl {
  const { approvals } = opts;
  const queue: QueueEntry[] = [];
  const active = new Map<ID, ActiveEntry>();
  let pumping = false;

  const key = (e: { run: AgentRun; lane: Lane }) => `${e.run.threadId}\u0000${e.run.agentId}\u0000${e.lane}`;
  const coordinator = () => opts.getCoordinator();

  function emitRun(run: AgentRun) {
    try {
      ctx.bus.emit("run.updated", run);
    } catch (e) {
      ctx.log.warn("emit run.updated failed", e);
    }
  }

  function updateRun(run: AgentRun, patch: Partial<Omit<AgentRun, "id">>): AgentRun {
    Object.assign(run, patch);
    try {
      const saved = ctx.repos.runs.update(run.id, patch);
      Object.assign(run, saved);
    } catch (e) {
      ctx.log.warn("persist run failed", e);
    }
    emitRun({ ...run });
    return run;
  }

  function maxParallel(): number {
    try {
      const n = Number(ctx.repos.settings.get().maxParallelRuns);
      if (Number.isFinite(n) && n >= 1) return Math.floor(n);
    } catch {
      /* ignore */
    }
    return 20;
  }

  function refreshThreadStatus(threadId: ID) {
    let next: ThreadStatus = "idle";
    if (approvals.pendingCount({ threadId }) > 0) next = "waiting-approval";
    else if ([...active.values()].some((a) => a.run.threadId === threadId) || queue.some((q) => q.run.threadId === threadId))
      next = "running";
    try {
      const thread = ctx.repos.threads.get(threadId);
      if (!thread) return;
      if (thread.status === next) return;
      const updated = ctx.repos.threads.update(threadId, { status: next });
      ctx.bus.emit("thread.updated", updated);
    } catch (e) {
      ctx.log.warn("thread status update failed", e);
    }
  }

  function onApprovalsChanged(threadId: ID, runId: ID) {
    const a = active.get(runId);
    if (a && a.run.status !== "cancelled") {
      const waiting = approvals.pendingCount({ runId }) > 0;
      const status: RunStatus = waiting ? "waiting-approval" : "running";
      if (a.run.status !== status) updateRun(a.run, { status });
    }
    refreshThreadStatus(threadId);
  }

  function enqueue(req: RunRequest): AgentRun {
    const taskId = req.taskId ?? null;
    // coalesce with an existing queued (not yet started) run of the same (thread, agent, task)
    const existing = queue.find(
      (q) => q.req.threadId === req.threadId && q.req.agentId === req.agentId && (q.req.taskId ?? null) === taskId,
    );
    if (existing) {
      existing.req = { ...existing.req, trigger: req.trigger };
      return { ...existing.run };
    }
    const run = ctx.repos.runs.create({
      threadId: req.threadId,
      agentId: req.agentId,
      taskId,
      status: "queued",
      startedAt: Date.now(),
    });
    const lane: Lane = !taskId && ctx.repos.threads.get(req.threadId)?.mode === "team" ? "chat" : "work";
    queue.push({ run, req: { ...req, taskId }, lane });
    emitRun({ ...run });
    refreshThreadStatus(req.threadId);
    queueMicrotask(pump);
    return { ...run };
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      const cap = maxParallel();
      while (active.size < cap) {
        const busy = new Set([...active.values()].map(key));
        const idx = queue.findIndex((q) => !busy.has(key(q)));
        if (idx < 0) break;
        const [entry] = queue.splice(idx, 1);
        const abort = new AbortController();
        const a: ActiveEntry = { run: entry!.run, req: entry!.req, lane: entry!.lane, abort };
        active.set(a.run.id, a);
        void execute(a)
          .catch((e) => ctx.log.error("run crashed", e))
          .finally(() => {
            active.delete(a.run.id);
            refreshThreadStatus(a.run.threadId);
            queueMicrotask(pump);
          });
      }
    } finally {
      pumping = false;
    }
  }

  function cancel(runId: ID) {
    const qi = queue.findIndex((q) => q.run.id === runId);
    if (qi >= 0) {
      const [entry] = queue.splice(qi, 1);
      updateRun(entry!.run, { status: "cancelled", endedAt: Date.now() });
      refreshThreadStatus(entry!.run.threadId);
      safeFinished(entry!.run, "", null);
      return;
    }
    const a = active.get(runId);
    if (a) {
      a.abort.abort();
      approvals.denyRun(runId);
    }
  }

  function cancelThread(threadId: ID) {
    for (const q of [...queue]) if (q.run.threadId === threadId) cancel(q.run.id);
    for (const a of [...active.values()]) if (a.run.threadId === threadId) cancel(a.run.id);
    approvals.denyThread(threadId);
  }

  function activeRuns(threadId?: ID): AgentRun[] {
    const list = [...[...active.values()].map((a) => a.run), ...queue.map((q) => q.run)];
    return (threadId ? list.filter((r) => r.threadId === threadId) : list).map((r) => ({ ...r }));
  }

  function safeFinished(run: AgentRun, finalText: string, messageId: ID | null) {
    try {
      coordinator().onRunFinished({ run: { ...run }, finalText, messageId });
    } catch (e) {
      ctx.log.warn("coordinator.onRunFinished failed", e);
    }
  }

  function safeAgentName(agentId: ID): string | null {
    try {
      return ctx.repos.agents.get(agentId)?.name ?? null;
    } catch {
      return null;
    }
  }

  function postSystemMessage(threadId: ID, text: string) {
    try {
      const m = ctx.repos.messages.create({
        threadId,
        role: "system",
        agentId: null,
        toAgentId: null,
        visibility: "public",
        parts: [{ type: "text", text }],
        streaming: false,
        runId: null,
        replyToId: null,
      });
      ctx.bus.emit("message.created", m);
    } catch (e) {
      ctx.log.warn("post system message failed", e);
    }
  }

  function resolveAccount(agent: AgentProfile): AccountWithSecret | null {
    const candidates: (ID | null | undefined)[] = [agent.accountId];
    try {
      candidates.push(ctx.repos.kv.get<string>("settings.defaultAccountId"));
    } catch {
      /* ignore */
    }
    try {
      const s = ctx.repos.settings.get() as Record<string, unknown>;
      if (typeof s.defaultAccountId === "string") candidates.push(s.defaultAccountId);
    } catch {
      /* ignore */
    }
    for (const id of candidates) {
      if (!id) continue;
      try {
        if (ctx.repos.accounts.get(id)) return ctx.providers.accountWithSecret(id);
      } catch {
        /* try next */
      }
    }
    try {
      const accounts = ctx.repos.accounts.list();
      const first = accounts.find((a) => a.status === "connected") ?? null;
      if (first) return ctx.providers.accountWithSecret(first.id);
    } catch (e) {
      ctx.log.warn("account lookup failed", e);
    }
    return null;
  }

  /**
   * agent.model → account.defaultModel → first model. When the agent is running on a fallback
   * account (not its own), its configured model is only kept if that account knows it.
   */
  function pickModel(agent: AgentProfile, account: AccountWithSecret): string {
    const fallback = account.defaultModel || account.models?.[0]?.id || "";
    if (!agent.model) return fallback;
    if (agent.accountId && agent.accountId === account.id) return agent.model;
    const known = account.models ?? [];
    if (!known.length || known.some((m) => m.id === agent.model)) return agent.model;
    return fallback || agent.model;
  }

  // ───────────── run execution ─────────────

  async function execute(a: ActiveEntry): Promise<void> {
    const { run, req, abort } = a;
    const signal = abort.signal;
    let stream: MessageStream | null = null;
    let finalStatus: RunStatus = "done";
    let errorText: string | undefined;
    let activityTimer: NodeJS.Timeout | null = null;
    let pendingActivity: string | null = null;
    let lastActivityEmit = 0;
    let notified = false;
    let bill: { thread: Thread; agent: AgentProfile; account: AccountWithSecret; model: string } | null = null;

    updateRun(run, { status: "running", startedAt: Date.now() });
    refreshThreadStatus(run.threadId);

    const setActivity = (text: string) => {
      pendingActivity = text.slice(0, 200);
      const now = Date.now();
      const flush = () => {
        activityTimer = null;
        if (pendingActivity == null) return;
        const act = pendingActivity;
        pendingActivity = null;
        lastActivityEmit = Date.now();
        if (run.status === "running" || run.status === "waiting-approval") {
          run.activity = act;
          emitRun({ ...run });
        }
      };
      if (now - lastActivityEmit >= ACTIVITY_MS) flush();
      else if (!activityTimer) activityTimer = setTimeout(flush, ACTIVITY_MS - (now - lastActivityEmit));
    };

    try {
      const thread = ctx.repos.threads.get(run.threadId);
      if (!thread) throw new Error("Thread not found");
      const profile = ctx.repos.agents.get(run.agentId);
      if (!profile) throw new Error("Agent not found (it may have been deleted)");
      // the chat's mode and model apply to everything below
      const policy = effectivePolicy(profile, thread);
      const agent: AgentProfile = { ...profile, permissionMode: policy.permission };
      if (!agent.enabled) throw new Error(`Agent "${agent.name}" is disabled`);
      const project = ctx.repos.projects.get(thread.projectId);
      if (!project) throw new Error("Project not found");
      const task = req.taskId ? ctx.repos.tasks.get(req.taskId) : null;

      const account = resolveAccount(agent);
      if (!account) {
        postSystemMessage(
          run.threadId,
          `⚠️ ${agent.name} chưa có tài khoản AI để chạy. Hãy thêm tài khoản (API key hoặc đăng nhập Claude / ChatGPT / Gemini) trong Settings → Accounts, rồi gửi lại tin nhắn.\n(No AI account is connected – add one in Settings → Accounts.)`,
        );
        notified = true;
        throw new Error("No connected account – add one in Settings");
      }
      let provider: Provider;
      try {
        provider = ctx.providers.get(account.kind);
      } catch (e) {
        throw new Error(`Provider "${account.kind}" is not available: ${errMsg(e)}`);
      }
      const model = (thread.mode === "solo" && thread.model) || pickModel(agent, account);
      if (!model && !provider.info.selfExecutesTools) throw new Error(`Account "${account.label}" has no model – pick one in the agent settings`);

      updateRun(run, { accountId: account.id, model, chatMode: thread.chatMode ?? null });
      bill = { thread, agent, account, model };

      // mark task in progress
      if (task && task.status === "todo") {
        try {
          const t = ctx.repos.tasks.update(task.id, { status: "in_progress" });
          ctx.bus.emit("task.updated", t);
        } catch (e) {
          ctx.log.warn("task status update failed", e);
        }
      }

      // agent message
      const created = ctx.repos.messages.create({
        threadId: run.threadId,
        role: "agent",
        agentId: agent.id,
        toAgentId: null,
        visibility: "public",
        parts: [],
        streaming: true,
        runId: run.id,
        replyToId: req.trigger.messageId ?? null,
      });
      ctx.bus.emit("message.created", created);
      stream = new MessageStream(ctx, { ...created, parts: [] });

      const teammates = thread.participantAgentIds
        .filter((id) => id !== agent.id)
        .map((id) => ctx.repos.agents.get(id))
        .filter((x): x is AgentProfile => !!x);
      let system = coordinator().buildSystemPrompt({ thread, agent, task, project, teammates });
      if (policy.plan) system += `\n\n${planModePrompt(thread.mode === "team")}`;

      const talkOnly = a.lane === "chat";
      const tools = resolveTools(thread, agent, task, talkOnly);
      const history = buildHistory(thread, agent, task, req.trigger, created.id);

      if (provider.info.selfExecutesTools) {
        await runAgentProvider({ provider, account, model, system, history, tools, thread, agent, project, run, signal, stream, setActivity, talkOnly });
      } else {
        await runModelProvider({ provider, account, model, system, history, tools, thread, agent, project, run, signal, stream, setActivity, talkOnly });
      }
      if (signal.aborted) finalStatus = "cancelled";
    } catch (e) {
      if (signal.aborted) {
        finalStatus = "cancelled";
      } else {
        finalStatus = "error";
        errorText = errMsg(e);
        ctx.log.warn(`run ${run.id} failed: ${errorText}`);
        if (stream) {
          try {
            stream.addPart({ type: "text", text: `⚠️ ${errorText}` });
          } catch {
            /* ignore */
          }
        } else if (!notified) {
          const name = safeAgentName(run.agentId);
          postSystemMessage(run.threadId, `⚠️ ${name ? name + ": " : ""}${errorText}`);
        }
      }
    } finally {
      if (activityTimer) clearTimeout(activityTimer);
    }

    // finalize message
    let finalText = "";
    let messageId: ID | null = null;
    if (stream) {
      messageId = stream.msg.id;
      if (a.lane === "chat") {
        // CLI members use the board over MCP, so the cards of the tasks they put there are added here
        const shown = new Set(stream.msg.parts.map((p) => (p.type === "task_ref" ? p.taskId : "")));
        for (const t of ctx.repos.tasks.listByThread(run.threadId)) {
          if (t.createdByAgentId === run.agentId && t.createdAt >= run.startedAt && !shown.has(t.id)) stream.addPart({ type: "task_ref", taskId: t.id });
        }
      }
      stream.textOf(); // flush pending deltas before touching the parts
      for (let i = 0; i < stream.msg.parts.length; i++) {
        const p = stream.msg.parts[i]!;
        if (p.type === "text") p.text = dropRepeat(p.text);
        if (p.type === "tool_call" && (p.status === "pending" || p.status === "running" || p.status === "awaiting-approval")) {
          const st: ToolCallStatus = finalStatus === "done" ? "done" : "error";
          p.status = st;
          if (st === "error") {
            p.isError = true;
            if (!p.output) p.output = finalStatus === "cancelled" ? "Cancelled" : "Interrupted";
          }
        }
      }
      if (finalStatus === "cancelled" && !stream.msg.parts.length) {
        stream.msg.parts.push({ type: "text", text: "⏹️ Stopped." });
      }
      finalText = stream.textOf();
      stream.close();
    }
    updateRun(run, { status: finalStatus, endedAt: Date.now(), error: errorText, activity: undefined });
    if (bill) {
      try {
        ctx.repos.usage.record(run, bill);
      } catch (e) {
        ctx.log.warn("record usage failed", e);
      }
    }
    approvals.denyRun(run.id);
    safeFinished(run, finalText, messageId);
  }

  /** talkOnly: in a group chat turn members only read and coordinate; changes happen inside a claimed task */
  function resolveTools(thread: Thread, agent: AgentProfile, task: Task | null, talkOnly: boolean): Tool[] {
    const names: string[] = [];
    try {
      for (const t of ctx.tools.forAgent(agent.tools ?? [])) names.push(t.name);
    } catch (e) {
      ctx.log.warn("tools.forAgent failed", e);
    }
    let granted: string[] = [];
    try {
      granted = coordinator().extraTools(thread, agent, task);
      names.push(...granted);
    } catch (e) {
      ctx.log.warn("coordinator.extraTools failed", e);
    }
    const seen = new Set<string>();
    const out: Tool[] = [];
    for (const n of names) {
      if (seen.has(n)) continue;
      seen.add(n);
      const t = ctx.tools.get(n);
      if (!t) continue;
      // a group chat has its own coordination tools; the solo ones (broadcasts…) would only add noise
      if (thread.mode === "team" && t.category === "orchestration" && !granted.includes(n)) continue;
      if ((talkOnly || agent.permissionMode === "read-only") && !(t.readOnly || t.category === "orchestration")) continue;
      out.push(t);
    }
    return out;
  }

  function buildHistory(thread: Thread, agent: AgentProfile, task: Task | null, trigger: RunTrigger, excludeId: ID): ProviderMessage[] {
    let messages: Message[] = [];
    try {
      messages = ctx.repos.messages.listByThread(thread.id, { limit: HISTORY_LIMIT }).filter((m) => m.id !== excludeId);
    } catch (e) {
      ctx.log.warn("load history failed", e);
    }
    let history: ProviderMessage[] = [];
    try {
      history = coordinator().buildHistory({ thread, agent, messages, task, trigger });
    } catch (e) {
      ctx.log.warn("coordinator.buildHistory failed, using fallback", e);
      const last = [...messages].reverse().find((m) => m.role === "user");
      const text = last?.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n").trim();
      history = [{ role: "user", content: [{ type: "text", text: text || task?.description || "Continue." }] }];
    }
    if (!history.length || history[0]!.role !== "user") {
      history.unshift({ role: "user", content: [{ type: "text", text: task ? `Task: ${task.title}\n${task.description}` : "Continue." }] });
    }
    return history;
  }

  interface RunArgs {
    provider: Provider;
    account: AccountWithSecret;
    model: string;
    system: string;
    history: ProviderMessage[];
    tools: Tool[];
    thread: Thread;
    agent: AgentProfile;
    project: Project;
    run: AgentRun;
    signal: AbortSignal;
    stream: MessageStream;
    setActivity: (t: string) => void;
    talkOnly: boolean;
  }

  /** call provider.run so that nothing it does can crash us; returns error message if any */
  async function callProvider(provider: Provider, input: RunInput, onEvent: (e: ProviderEvent) => void): Promise<void> {
    let abandoned = false;
    const running = (async () =>
      provider.run(input, (e) => {
        if (abandoned) return;
        try {
          onEvent(e);
        } catch (err) {
          ctx.log.warn("provider event handler failed", err);
        }
      }))();
    await raceAbort(running, input.signal, () => {
      abandoned = true;
      ctx.log.warn(`provider ${provider.info.kind} ignored cancellation; abandoning run ${input.meta.runId}`);
      running.catch(() => undefined);
    });
  }

  function handleCommonEvent(e: ProviderEvent, args: RunArgs, state: { error?: string; stopReason?: string }): boolean {
    const { stream, run } = args;
    switch (e.type) {
      case "text_delta":
        stream.appendText("text", e.text);
        return true;
      case "thinking_delta":
        stream.appendText("thinking", e.text);
        return true;
      case "usage":
        stream.setUsage(e.usage);
        updateRun(run, { usage: addUsage(run.usage, e.usage) });
        return true;
      case "activity":
        args.setActivity(e.text);
        return true;
      case "error":
        state.error = e.message;
        return true;
      case "done":
        state.stopReason = e.stopReason;
        return true;
      default:
        return false;
    }
  }

  // ───── model providers: HipIDE tool loop ─────

  async function runModelProvider(args: RunArgs) {
    const { provider, account, model, system, tools, agent, run, signal, stream, thread, project } = args;
    const specs = tools.map(toSpec);
    const allowed = new Map(tools.map((t) => [t.name, t]));
    const history = [...args.history];

    const maxSteps = args.talkOnly ? TALK_STEPS : MAX_STEPS;
    for (let step = 0; step < maxSteps; step++) {
      if (signal.aborted) return;
      const state: { error?: string; stopReason?: string } = {};
      const calls: Array<{ callId: string; name: string; input: unknown; index: number }> = [];
      let assistantBlocks: ProviderBlock[] | null = null;
      let stepText = "";

      args.setActivity(step === 0 ? "thinking…" : "continuing…");
      await callProvider(
        provider,
        {
          account,
          model,
          system,
          history,
          tools: specs,
          cwd: project.rootPath,
          permissionMode: agent.permissionMode,
          effort: thread.effort,
          signal,
          meta: { threadId: thread.id, agentId: agent.id, runId: run.id },
        },
        (e) => {
          if (e.type === "text_delta") stepText += e.text;
          if (handleCommonEvent(e, args, state)) return;
          if (e.type === "tool_call") {
            const index = stream.addPart({ type: "tool_call", callId: e.callId, tool: e.name, input: e.input, status: "pending" });
            calls.push({ callId: e.callId, name: e.name, input: e.input, index });
          } else if (e.type === "assistant_blocks") {
            assistantBlocks = e.blocks;
          } else if (e.type === "native_tool") {
            upsertNativeTool(stream, e);
          }
        },
      );
      if (signal.aborted) return;
      if (state.error) throw new Error(state.error);
      if (state.stopReason === "error") throw new Error("The model provider reported an error");
      if (state.stopReason === "refusal" && !stepText) stream.addPart({ type: "text", text: "⚠️ The model refused to answer." });

      const wantsTools = calls.length > 0 && (state.stopReason === "tool_use" || state.stopReason == null);
      if (!wantsTools) {
        if (state.stopReason === "max_tokens") stream.addPart({ type: "text", text: "⚠️ Output limit reached (max_tokens)." });
        for (const c of calls) stream.updateToolPart(c.index, { status: "error", isError: true, output: "Not executed (model stopped)" });
        return;
      }

      const blocks: ProviderBlock[] =
        assistantBlocks ??
        [
          ...(stepText ? [{ type: "text", text: stepText } as ProviderBlock] : []),
          ...calls.map((c) => ({ type: "tool_use", id: c.callId, name: c.name, input: c.input }) as ProviderBlock),
        ];

      const results = await Promise.all(calls.map((c) => executeToolCall(args, allowed, c)));
      const last = results[results.length - 1];
      if (last && args.talkOnly && step >= maxSteps - 3) last.content += "\n\n[HipIDE]: Enough looking around. Say what you have to say and end your turn now.";
      history.push({ role: "assistant", content: blocks });
      history.push({
        role: "user",
        content: results.map((r, i) => ({ type: "tool_result", toolUseId: calls[i]!.callId, content: r.content, isError: r.isError })),
      });
      if (signal.aborted) return;
    }
    if (!args.talkOnly) stream.addPart({ type: "text", text: `⚠️ Stopped after ${MAX_STEPS} tool steps. Send a message to continue.` });
  }

  async function executeToolCall(
    args: RunArgs,
    allowed: Map<string, Tool>,
    call: { callId: string; name: string; input: unknown; index: number },
  ): Promise<{ content: string; isError: boolean }> {
    const { agent, run, thread, project, signal, stream } = args;
    const fail = (status: ToolCallStatus, msg: string) => {
      stream.updateToolPart(call.index, { status, isError: true, output: msg });
      return { content: msg, isError: true };
    };
    const tool = allowed.get(call.name);
    if (!tool) return fail("error", `Tool "${call.name}" is not available to this agent.`);
    if (signal.aborted) return fail("error", "Cancelled");

    const verdict = judgeCall(thread.id, agent, project, { name: tool.name, input: call.input, category: tool.category, readOnly: tool.readOnly });
    if (verdict === "deny") return fail("denied", PLAN_DENIED);
    if (verdict === "ask") {
      stream.updateToolPart(call.index, { status: "awaiting-approval" });
      args.setActivity(`waiting for approval: ${tool.name}`);
      const decision = await approvals.request(
        {
          threadId: thread.id,
          runId: run.id,
          agentId: agent.id,
          callId: call.callId,
          tool: tool.name,
          input: call.input,
          summary: summarizeCall(tool, tool.name, call.input),
        },
        signal,
      );
      if (decision !== "allow" || signal.aborted) {
        stream.updateToolPart(call.index, { status: "denied", isError: true, output: "Denied by user" });
        return { content: "The user denied permission to run this tool call. Do not retry it; ask the user or choose another approach.", isError: true };
      }
    }

    stream.updateToolPart(call.index, { status: "running" });
    args.setActivity(summarizeCall(tool, tool.name, call.input));
    try {
      const result = await raceAbort<Awaited<ReturnType<Tool["execute"]>>>(tool.execute(call.input ?? {}, {
        app: ctx,
        projectId: project.id,
        projectRoot: project.rootPath,
        threadId: thread.id,
        agentId: agent.id,
        runId: run.id,
        callId: call.callId,
        signal,
        onOutput: (chunk) => {
          if (!signal.aborted) stream.appendToolOutput(call.index, chunk);
        },
      }), signal, () => ({ content: "Cancelled", isError: true }));
      const content = typeof result?.content === "string" ? result.content : String(result?.content ?? "");
      const isError = !!result?.isError;
      stream.updateToolPart(call.index, {
        status: isError ? "error" : "done",
        isError: isError || undefined,
        output: truncate(content, STORED_OUTPUT_MAX),
      });
      for (const p of result?.parts ?? []) stream.addPart(p);
      return { content: truncate(content, MODEL_OUTPUT_MAX), isError };
    } catch (e) {
      if (signal.aborted) return fail("error", "Cancelled");
      return fail("error", `Tool error: ${errMsg(e)}`);
    }
  }

  /** live: the user may switch the chat's mode (or an agent's permissions) while agents are working */
  function judgeCall(threadId: ID, agent: AgentProfile, project: Project, call: ToolCallInfo): Verdict {
    const policy = effectivePolicy(ctx.repos.agents.get(agent.id) ?? agent, ctx.repos.threads.get(threadId));
    return judge(policy, call, project.rootPath, () => ctx.repos.approvalRules.isAllowed(agent.id, call.name));
  }

  function upsertNativeTool(stream: MessageStream, e: Extract<ProviderEvent, { type: "native_tool" }>) {
    const idx = stream.findToolPart(e.callId);
    const output = e.output != null ? truncate(e.output, STORED_OUTPUT_MAX) : undefined;
    if (idx < 0) {
      stream.addPart({
        type: "tool_call",
        callId: e.callId,
        tool: e.name,
        input: e.input,
        status: e.status,
        ...(output != null ? { output } : {}),
        ...(e.isError ? { isError: true } : {}),
      });
    } else {
      const patch: Partial<ToolCallPart> = { status: e.status };
      if (e.input !== undefined && e.input !== null) patch.input = e.input;
      if (output != null) patch.output = output;
      if (e.isError != null) patch.isError = e.isError || undefined;
      stream.updateToolPart(idx, patch);
    }
  }

  // ───── agent providers (CLI) ─────

  async function runAgentProvider(args: RunArgs) {
    const { provider, account, model, system, history, tools, thread, agent, project, run, signal, stream } = args;
    // group chat: a resumed session would miss what the others wrote meanwhile, so send the transcript instead
    const sessionKvKey = thread.mode === "team" ? null : `session:${thread.id}:${agent.id}`;
    let sessionKey: string | null = null;
    try {
      if (sessionKvKey) sessionKey = ctx.repos.kv.get<string>(sessionKvKey);
    } catch {
      /* ignore */
    }

    const hostToolNames = tools.filter((t) => HOST_MCP_CATEGORIES.has(t.category)).map((t) => t.name);
    let bridge: { url: string; token: string; close(): void } | null = null;
    try {
      if (hostToolNames.length && ctx.mcpBridge) {
        bridge = ctx.mcpBridge.open({ threadId: thread.id, runId: run.id, agentId: agent.id, projectId: project.id, toolNames: hostToolNames });
      }
    } catch (e) {
      ctx.log.warn("mcp bridge open failed", e);
    }
    let extraMcpServers: Array<{ name: string; config: Record<string, unknown> }> = [];
    try {
      extraMcpServers = ctx.connectors?.mcpServerConfigs() ?? [];
    } catch (e) {
      ctx.log.warn("mcpServerConfigs failed", e);
    }

    const state: { error?: string; stopReason?: string } = {};
    try {
      args.setActivity("starting…");
      await callProvider(
        provider,
        {
          account,
          model,
          system,
          history,
          tools: tools.map(toSpec),
          cwd: project.rootPath,
          permissionMode: args.talkOnly && agent.permissionMode !== "read-only" ? "ask" : agent.permissionMode,
          effort: thread.effort,
          signal,
          sessionKey,
          hostMcp: bridge ? { name: "hipide", url: bridge.url } : null,
          extraMcpServers,
          requestApproval: async (r) => {
            if (args.talkOnly) return "deny";
            const verdict = judgeCall(thread.id, agent, project, { name: r.tool, input: r.input });
            if (verdict !== "ask") return verdict;
            const idx = stream.findToolPart(r.callId);
            if (idx >= 0) stream.updateToolPart(idx, { status: "awaiting-approval" });
            const decision = await approvals.request(
              { threadId: thread.id, runId: run.id, agentId: agent.id, callId: r.callId, tool: r.tool, input: r.input, summary: r.summary },
              signal,
            );
            const idx2 = stream.findToolPart(r.callId);
            if (idx2 >= 0) stream.updateToolPart(idx2, decision === "allow" ? { status: "running" } : { status: "denied", isError: true });
            return decision;
          },
          meta: { threadId: thread.id, agentId: agent.id, runId: run.id },
        },
        (e) => {
          if (handleCommonEvent(e, args, state)) return;
          if (e.type === "native_tool") {
            upsertNativeTool(stream, e);
            if (e.status === "running" || e.status === "pending") args.setActivity(`${e.name}`);
          } else if (e.type === "session") {
            try {
              if (sessionKvKey) ctx.repos.kv.set(sessionKvKey, e.sessionKey);
            } catch (err) {
              ctx.log.warn("store session key failed", err);
            }
          } else if (e.type === "tool_call") {
            // agent providers should not emit this; show it anyway
            stream.addPart({ type: "tool_call", callId: e.callId, tool: e.name, input: e.input, status: "done" });
          }
        },
      );
    } finally {
      try {
        bridge?.close();
      } catch (e) {
        ctx.log.warn("mcp bridge close failed", e);
      }
    }
    if (signal.aborted) return;
    if (state.error) throw new Error(state.error);
    if (state.stopReason === "error") throw new Error("The agent CLI reported an error");
  }

  // ───── recover stale state from a previous process ─────
  try {
    for (const r of ctx.repos.runs.list({ activeOnly: true })) {
      ctx.repos.runs.update(r.id, { status: "error", error: "Interrupted (server restarted)", endedAt: Date.now() });
      try {
        for (const m of ctx.repos.messages.listByThread(r.threadId, { limit: 200 })) {
          if (m.streaming) ctx.repos.messages.update(m.id, { streaming: false });
        }
      } catch {
        /* ignore */
      }
    }
    for (const t of ctx.repos.threads.list({ includeArchived: true })) {
      if (t.status === "running" || t.status === "waiting-approval") ctx.repos.threads.update(t.id, { status: "idle" });
    }
  } catch (e) {
    ctx.log.warn("run recovery failed", e);
  }

  return { enqueue, cancel, cancelThread, activeRuns, refreshThreadStatus, onApprovalsChanged };
}
