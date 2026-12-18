import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentProfile, AgentRun, ID, RpcParams, RunStatus, Thread } from "@hipide/shared";
import {
  Activity,
  Crown,
  Network,
  Pencil,
  Plus,
  Search,
  Settings2,
  ShieldAlert,
  Square,
  UserMinus,
  User,
  Users,
} from "lucide-react";
import { AgentAvatar, Badge, Button, Empty, Input, Spinner, Tabs, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore, useAgents, useApprovals, useRuns, useThread } from "@/stores/data";
import { useTasks } from "@/features/tasks/useTasks";
import { AgentEditor } from "./AgentEditor";
import { TeamGraph } from "./TeamGraph";
import { errMsg, formatElapsed, formatTokens, isActiveRun, roleLabel } from "./constants";

const GRAPH_KEY = "hipide.agentsPanel.graph";

const RUN_META: Record<RunStatus, { label: string; tone: "default" | "ok" | "warn" | "err" | "accent" }> = {
  queued: { label: "Queued", tone: "default" },
  running: { label: "Running", tone: "accent" },
  "waiting-approval": { label: "Needs approval", tone: "warn" },
  done: { label: "Done", tone: "ok" },
  error: { label: "Error", tone: "err" },
  cancelled: { label: "Cancelled", tone: "default" },
};

/** ticks every second while `active` so elapsed times stay live */
function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

type ThreadPatch = RpcParams<"threads.update">["patch"];

const runTokens = (r: AgentRun) => (r.usage ? r.usage.inputTokens + r.usage.outputTokens : 0);

async function updateThread(id: ID, patch: ThreadPatch) {
  try {
    const t = await rpc("threads.update", { id, patch });
    dataStore.upsertThread(t);
    return t;
  } catch (e) {
    toast.error("Could not update thread", { description: errMsg(e) });
    return null;
  }
}

export function AgentsPanel({ threadId }: { threadId: ID | null }) {
  const thread = useThread(threadId);
  const agents = useAgents() ?? [];
  const runs = useRuns(threadId ?? null);
  const approvals = useApprovals(threadId ?? null);
  const { tasks } = useTasks(threadId);
  const openSettings = useApp((s) => s.openSettings);

  const [graph, setGraph] = useState(() => {
    try {
      return localStorage.getItem(GRAPH_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [adding, setAdding] = useState(false);
  const [editAgent, setEditAgent] = useState<ID | null>(null);
  const [stopping, setStopping] = useState<Record<string, boolean>>({});

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const activeRuns = runs.filter(isActiveRun);
  const now = useNow(activeRuns.length > 0);

  useEffect(() => {
    try {
      localStorage.setItem(GRAPH_KEY, graph ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [graph]);

  if (!threadId) {
    return (
      <Empty icon={<Users className="h-7 w-7" />} title="No thread selected">
        Open a chat to see its agents and live runs.
      </Empty>
    );
  }
  if (!thread) {
    return (
      <div className="flex h-full items-center justify-center text-faint">
        <Spinner className="h-4 w-4" />
      </div>
    );
  }

  const leadId = thread.leadAgentId;
  const participantIds = [...thread.participantAgentIds];
  if (leadId && !participantIds.includes(leadId)) participantIds.unshift(leadId);
  // lead first, keep the rest in thread order
  participantIds.sort((a, b) => Number(b === leadId) - Number(a === leadId));

  const runsByAgent = new Map<ID, AgentRun[]>();
  for (const r of runs) {
    const list = runsByAgent.get(r.agentId) ?? [];
    list.push(r);
    runsByAgent.set(r.agentId, list);
  }
  const approvalsByAgent = new Map<ID, number>();
  for (const a of approvals) approvalsByAgent.set(a.agentId, (approvalsByAgent.get(a.agentId) ?? 0) + 1);
  const taskTitle = new Map(tasks.map((t) => [t.id, t.title]));
  const totalTokens = runs.reduce((n, r) => n + runTokens(r), 0);
  const totalCost = runs.reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0);
  // agents that ran here but are no longer participants
  const outsiders = [...runsByAgent.keys()].filter((id) => !participantIds.includes(id));

  const stop = async (runId?: ID) => {
    const key = runId ?? "__all__";
    setStopping((s) => ({ ...s, [key]: true }));
    try {
      await rpc("chat.stop", runId ? { threadId, runId } : { threadId });
      toast.success(runId ? "Stopping run" : "Stopping all runs");
    } catch (e) {
      toast.error("Could not stop", { description: errMsg(e) });
    } finally {
      setStopping((s) => ({ ...s, [key]: false }));
    }
  };

  const setMode = (mode: Thread["mode"]) => {
    if (mode === thread.mode) return;
    const patch: ThreadPatch = { mode };
    if (mode === "team" && !thread.leadAgentId && thread.participantAgentIds[0]) patch.leadAgentId = thread.participantAgentIds[0];
    void updateThread(thread.id, patch);
  };

  const setLead = (id: ID) => {
    const participants = thread.participantAgentIds.includes(id) ? thread.participantAgentIds : [...thread.participantAgentIds, id];
    void updateThread(thread.id, { leadAgentId: id, participantAgentIds: participants }).then((t) => t && toast.success(`${agentMap.get(id)?.name ?? "Agent"} is now ${thread.mode === "team" ? "the lead" : "the main agent"}`));
  };

  const addParticipant = (id: ID) => {
    if (thread.participantAgentIds.includes(id)) return;
    const participants = [...thread.participantAgentIds, id];
    const patch: ThreadPatch = { participantAgentIds: participants };
    if (!thread.leadAgentId) patch.leadAgentId = id;
    void updateThread(thread.id, patch);
  };

  const removeParticipant = (id: ID) => {
    const participants = thread.participantAgentIds.filter((x) => x !== id);
    const patch: ThreadPatch = { participantAgentIds: participants };
    if (thread.leadAgentId === id) patch.leadAgentId = participants[0] ?? null;
    void updateThread(thread.id, patch);
  };

  const candidates = agents.filter((a) => !participantIds.includes(a.id));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* header */}
      <div className="flex items-center gap-2 px-3 py-2">
        <Users className="h-3.5 w-3.5 text-muted" />
        <span className="text-xs font-semibold">Agents</span>
        {activeRuns.length > 0 && (
          <Badge tone="accent" className="gap-1">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
            {activeRuns.length} running
          </Badge>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <Button size="icon" variant="ghost" title={graph ? "Hide team graph" : "Show team graph"} onClick={() => setGraph((v) => !v)} className={cn(graph && "bg-hover text-fg")}>
            <Network className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon" variant="ghost" title="Manage agents" onClick={() => openSettings("agents")}>
            <Settings2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-2 px-3 pb-2">
        <Tabs<Thread["mode"]>
          value={thread.mode}
          onChange={setMode}
          items={[
            { value: "solo", label: <span className="inline-flex items-center gap-1"><User className="h-3 w-3" /> Solo</span> },
            { value: "team", label: <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" /> Team</span> },
          ]}
        />
        {activeRuns.length > 0 && (
          <Button size="sm" variant="danger" className="ml-auto h-6 px-2" loading={stopping.__all__} onClick={() => stop()} title="Stop every run in this thread">
            <Square className="h-3 w-3 fill-current" /> Stop all
          </Button>
        )}
      </div>
      <div className="px-3 pb-2 text-[10.5px] leading-snug text-faint">
        {thread.mode === "team"
          ? "The lead plans, splits work into tasks and delegates to teammates who run in parallel."
          : "One agent answers. Switch to Team to let a lead orchestrate several agents."}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {graph && (
          <div className="mb-3 px-1">
            <TeamGraph threadId={threadId} tasks={tasks} height={240} />
          </div>
        )}

        <SectionTitle>
          {thread.mode === "team" ? "Team" : "Agent"} <span className="font-normal">{participantIds.length}</span>
          <button className="ml-auto inline-flex items-center gap-0.5 font-normal normal-case text-faint hover:text-fg" onMouseDown={(e) => e.stopPropagation()} onClick={() => setAdding((v) => !v)}>
            <Plus className="h-3 w-3" /> Add
          </button>
        </SectionTitle>

        {adding && (
          <AddAgentPicker
            candidates={candidates}
            onPick={(id) => {
              addParticipant(id);
              setAdding(false);
            }}
            onClose={() => setAdding(false)}
            onCreate={() => {
              setAdding(false);
              openSettings("agents");
            }}
          />
        )}

        {participantIds.length === 0 && !adding && (
          <div className="mx-1 rounded-lg border border-dashed border-line px-3 py-4 text-center text-[11px] text-faint">
            No agents in this thread.{" "}
            <button className="text-accent hover:underline" onClick={() => setAdding(true)}>
              Add one
            </button>
          </div>
        )}

        <div className="space-y-1">
          {participantIds.map((id) => (
            <AgentRow
              key={id}
              agentId={id}
              agent={agentMap.get(id)}
              thread={thread}
              runs={runsByAgent.get(id) ?? []}
              approvals={approvalsByAgent.get(id) ?? 0}
              taskTitle={taskTitle}
              now={now}
              stopping={stopping}
              onStop={stop}
              onSetLead={() => setLead(id)}
              onRemove={() => removeParticipant(id)}
              onEdit={() => setEditAgent(id)}
            />
          ))}
        </div>

        {outsiders.length > 0 && (
          <>
            <SectionTitle className="mt-3">Other agents that ran here</SectionTitle>
            <div className="space-y-1">
              {outsiders.map((id) => (
                <AgentRow
                  key={id}
                  agentId={id}
                  agent={agentMap.get(id)}
                  thread={thread}
                  runs={runsByAgent.get(id) ?? []}
                  approvals={approvalsByAgent.get(id) ?? 0}
                  taskTitle={taskTitle}
                  now={now}
                  stopping={stopping}
                  onStop={stop}
                  onAdd={() => addParticipant(id)}
                  onEdit={() => setEditAgent(id)}
                />
              ))}
            </div>
          </>
        )}

        {runs.length > 0 && <RecentRuns runs={runs} agentMap={agentMap} taskTitle={taskTitle} now={now} stopping={stopping} onStop={stop} />}
      </div>

      {(totalTokens > 0 || totalCost > 0) && (
        <div className="flex items-center gap-3 border-t border-line px-3 py-1.5 text-[10.5px] text-faint">
          <span className="inline-flex items-center gap-1">
            <Activity className="h-3 w-3" /> {formatTokens(totalTokens)} tokens
          </span>
          {totalCost > 0 && <span>${totalCost.toFixed(totalCost < 1 ? 3 : 2)}</span>}
          <span className="ml-auto">{runs.length} runs</span>
        </div>
      )}

      <AgentEditor agentId={editAgent} open={!!editAgent} onClose={() => setEditAgent(null)} />
    </div>
  );
}

function SectionTitle({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("mb-1 flex items-center gap-1.5 px-1 text-[10.5px] font-medium text-faint", className)}>{children}</div>;
}

function AgentRow({
  agentId,
  agent,
  thread,
  runs,
  approvals,
  taskTitle,
  now,
  stopping,
  onStop,
  onSetLead,
  onRemove,
  onAdd,
  onEdit,
}: {
  agentId: ID;
  agent: AgentProfile | undefined;
  thread: Thread;
  runs: AgentRun[];
  approvals: number;
  taskTitle: Map<ID, string>;
  now: number;
  stopping: Record<string, boolean>;
  onStop(runId?: ID): void;
  onSetLead?(): void;
  onRemove?(): void;
  onAdd?(): void;
  onEdit(): void;
}) {
  const isLead = thread.leadAgentId === agentId;
  const active = runs.filter(isActiveRun);
  const latest = active[0] ?? runs[0];
  const tokens = runs.reduce((n, r) => n + runTokens(r), 0);
  const waiting = active.some((r) => r.status === "waiting-approval");

  return (
    <div
      className={cn(
        "group rounded-lg border px-2 py-1.5 transition-colors",
        active.length ? (waiting ? "border-warn/40 bg-warn/5" : "border-accent/40 bg-accent/5") : "border-transparent hover:border-line hover:bg-elev/60",
      )}
    >
      <div className="flex items-center gap-2">
        <div className="relative">
          {agent ? <AgentAvatar avatar={agent.avatar} color={agent.color} size={26} /> : <AgentAvatar avatar="?" color="#3b4253" size={26} />}
          {active.length > 0 && <span className={cn("absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 animate-pulse rounded-full ring-2 ring-panel", waiting ? "bg-warn" : "bg-ok")} />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={cn("truncate text-[12.5px] font-semibold", !agent?.enabled && agent && "text-muted line-through")}>{agent?.name ?? "Unknown agent"}</span>
            {isLead && (
              <Badge tone="warn" className="gap-0.5 px-1 py-0 text-[9.5px]">
                <Crown className="h-2.5 w-2.5" /> {thread.mode === "team" ? "Lead" : "Main"}
              </Badge>
            )}
            {approvals > 0 && (
              <Badge tone="warn" className="gap-0.5 px-1 py-0 text-[9.5px]" >
                <ShieldAlert className="h-2.5 w-2.5" /> {approvals}
              </Badge>
            )}
          </div>
          <div className="truncate text-[10.5px] text-muted">
            {agent ? roleLabel(agent.role) : "deleted"}
            {agent?.model ? ` · ${agent.model}` : ""}
            {tokens > 0 ? ` · ${formatTokens(tokens)} tok` : ""}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          {onAdd && (
            <IconBtn title="Add to thread" onClick={onAdd}>
              <Plus className="h-3 w-3" />
            </IconBtn>
          )}
          {onSetLead && !isLead && (
            <IconBtn title={thread.mode === "team" ? "Make lead" : "Make main agent"} onClick={onSetLead}>
              <Crown className="h-3 w-3" />
            </IconBtn>
          )}
          {agent && (
            <IconBtn title="Edit agent" onClick={onEdit}>
              <Pencil className="h-3 w-3" />
            </IconBtn>
          )}
          {onRemove && (
            <IconBtn title="Remove from thread" onClick={onRemove} danger>
              <UserMinus className="h-3 w-3" />
            </IconBtn>
          )}
        </div>
      </div>

      {active.map((r) => (
        <RunLine key={r.id} run={r} taskTitle={taskTitle} now={now} stopping={!!stopping[r.id]} onStop={() => onStop(r.id)} />
      ))}
      {active.length === 0 && latest && (latest.status === "error" || latest.status === "cancelled") && (
        <div className={cn("mt-1 truncate pl-[34px] text-[10.5px]", latest.status === "error" ? "text-err/80" : "text-faint")} title={latest.error}>
          {latest.status === "error" ? `Last run failed: ${latest.error ?? "error"}` : "Last run cancelled"}
        </div>
      )}
    </div>
  );
}

function RunLine({ run, taskTitle, now, stopping, onStop }: { run: AgentRun; taskTitle: Map<ID, string>; now: number; stopping: boolean; onStop(): void }) {
  const meta = RUN_META[run.status];
  const task = run.taskId ? taskTitle.get(run.taskId) : undefined;
  const tokens = runTokens(run);
  return (
    <div className="mt-1 flex items-start gap-1.5 pl-[34px]">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[10.5px]">
          <span className={cn("font-medium", meta.tone === "warn" ? "text-warn" : meta.tone === "accent" ? "text-accent" : "text-muted")}>{meta.label}</span>
          <span className="tabular-nums text-faint">{formatElapsed(now - run.startedAt)}</span>
          {tokens > 0 && <span className="tabular-nums text-faint">{formatTokens(tokens)} tok</span>}
        </div>
        <div className="truncate text-[11px] text-fg/80" title={run.activity}>
          {run.activity || (run.status === "queued" ? "waiting for a slot…" : "thinking…")}
        </div>
        {task && <div className="truncate text-[10.5px] text-faint" title={task}>Task: {task}</div>}
      </div>
      <button
        className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-faint hover:bg-err/15 hover:text-err disabled:opacity-50"
        title="Stop this run"
        disabled={stopping}
        onClick={onStop}
      >
        {stopping ? <Spinner className="h-3 w-3" /> : <Square className="h-2.5 w-2.5 fill-current" />}
      </button>
    </div>
  );
}

function RecentRuns({
  runs,
  agentMap,
  taskTitle,
  now,
  stopping,
  onStop,
}: {
  runs: AgentRun[];
  agentMap: Map<ID, AgentProfile>;
  taskTitle: Map<ID, string>;
  now: number;
  stopping: Record<string, boolean>;
  onStop(runId: ID): void;
}) {
  const [open, setOpen] = useState(false);
  const shown = runs.slice(0, 15);
  return (
    <div className="mt-3">
      <button className="w-full" onClick={() => setOpen((v) => !v)}>
        <SectionTitle>
          Runs <span className="font-normal">{runs.length}</span>
          <span className="ml-auto font-normal normal-case">{open ? "hide" : "show"}</span>
        </SectionTitle>
      </button>
      {open && (
        <div className="space-y-0.5">
          {shown.map((r) => {
            const a = agentMap.get(r.agentId);
            const meta = RUN_META[r.status];
            const active = isActiveRun(r);
            const task = r.taskId ? taskTitle.get(r.taskId) : undefined;
            return (
              <div key={r.id} className="flex items-center gap-2 rounded-md px-1.5 py-1 text-[11px] hover:bg-elev/60">
                {a ? <AgentAvatar avatar={a.avatar} color={a.color} size={16} /> : <AgentAvatar avatar="?" color="#3b4253" size={16} />}
                <div className="min-w-0 flex-1">
                  <div className="truncate">
                    <span className="font-medium">{a?.name ?? "Unknown"}</span>
                    {task && <span className="text-muted"> · {task}</span>}
                  </div>
                  {r.status === "error" && r.error && <div className="truncate text-[10px] text-err/80" title={r.error}>{r.error}</div>}
                </div>
                <Badge tone={meta.tone} className="px-1 py-0 text-[9.5px]">
                  {meta.label}
                </Badge>
                <span className="w-12 shrink-0 text-right tabular-nums text-[10px] text-faint">{formatElapsed((r.endedAt ?? now) - r.startedAt)}</span>
                {active && (
                  <button className="text-faint hover:text-err disabled:opacity-50" title="Stop" disabled={!!stopping[r.id]} onClick={() => onStop(r.id)}>
                    <Square className="h-2.5 w-2.5 fill-current" />
                  </button>
                )}
              </div>
            );
          })}
          {runs.length > shown.length && <div className="px-1.5 text-[10px] text-faint">+{runs.length - shown.length} older</div>}
        </div>
      )}
    </div>
  );
}

function AddAgentPicker({ candidates, onPick, onClose, onCreate }: { candidates: AgentProfile[]; onPick(id: ID): void; onClose(): void; onCreate(): void }) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const list = candidates
    .filter((a) => !q || `${a.name} ${a.role} ${a.description}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));

  useEffect(() => {
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [onClose]);
  useEffect(() => setIdx(0), [q]);

  return (
    <div ref={ref} className="mx-1 mb-2 overflow-hidden rounded-lg bg-elev shadow-lg">
      <div className="relative border-b border-line p-1.5">
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-3 w-3 -translate-y-1/2 text-faint" />
        <Input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Add agent…"
          className="h-7 pl-6 text-xs"
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            else if (e.key === "ArrowDown") {
              e.preventDefault();
              setIdx((i) => Math.min(i + 1, list.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIdx((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter" && list[idx]) onPick(list[idx].id);
          }}
        />
      </div>
      <div className="max-h-56 overflow-y-auto p-1">
        {list.length === 0 && <div className="px-2 py-3 text-center text-[11px] text-faint">{candidates.length ? "No match" : "All agents are already in this thread"}</div>}
        {list.map((a, i) => (
          <button
            key={a.id}
            onMouseEnter={() => setIdx(i)}
            onClick={() => onPick(a.id)}
            className={cn("flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left", i === idx && "bg-hover", !a.enabled && "opacity-60")}
          >
            <AgentAvatar avatar={a.avatar} color={a.color} size={20} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium">
                {a.name}
                {!a.enabled && <span className="ml-1 text-[10px] text-faint">(disabled)</span>}
              </div>
              <div className="truncate text-[10.5px] text-muted">{a.description || roleLabel(a.role)}</div>
            </div>
          </button>
        ))}
      </div>
      <button className="flex w-full items-center gap-1.5 border-t border-line px-2.5 py-1.5 text-[11px] text-muted hover:bg-hover hover:text-fg" onClick={onCreate}>
        <Plus className="h-3 w-3" /> Create a new agent…
      </button>
    </div>
  );
}

function IconBtn({ children, title, onClick, danger }: { children: ReactNode; title: string; onClick(): void; danger?: boolean }) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={cn("inline-flex h-5 w-5 items-center justify-center rounded text-faint hover:bg-hover", danger ? "hover:text-err" : "hover:text-fg")}
    >
      {children}
    </button>
  );
}

export default AgentsPanel;
