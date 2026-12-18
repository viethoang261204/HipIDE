import { useMemo, useState, type DragEvent } from "react";
import type { AgentProfile, ID, Task, TaskStatus } from "@hipide/shared";
import { CircleDashed, GitBranch, KanbanSquare, Link2, ListTodo, Maximize2, Plus } from "lucide-react";
import { AgentAvatar, Button, Empty, Modal, Spinner, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useAgents, useThread } from "@/stores/data";
import { STATUS_META, TASK_COLUMNS, useTasks } from "./useTasks";
import { TaskDetail } from "./TaskDetail";
import { TaskCreateForm } from "./TaskCreateForm";

const COMPACT_ORDER: TaskStatus[] = ["in_progress", "blocked", "review", "todo", "done", "failed", "cancelled"];

export function TaskBoard({ threadId, compact }: { threadId: ID | null; compact?: boolean }) {
  const { tasks, loading, error, patchLocal } = useTasks(threadId);
  const thread = useThread(threadId);
  const agents = useAgents() ?? [];
  const [selected, setSelected] = useState<ID | null>(null);
  const [creating, setCreating] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const numberOf = useMemo(() => new Map(tasks.map((t, i) => [t.id, i + 1])), [tasks]);
  const visible = tasks.filter((t) => t.status !== "cancelled");
  const done = visible.filter((t) => t.status === "done").length;

  const moveTask = async (task: Task, status: TaskStatus) => {
    if (task.status === status) return;
    const prev = task.status;
    patchLocal(task.id, { status });
    try {
      await rpc("tasks.update", { id: task.id, patch: { status } });
    } catch (e) {
      patchLocal(task.id, { status: prev });
      toast.error("Could not move task", { description: e instanceof Error ? e.message : String(e) });
    }
  };

  if (!threadId) {
    return <Empty icon={<ListTodo className="h-7 w-7" />} title="No thread selected">Open a chat to see its task board.</Empty>;
  }

  const ctx = { agentMap, numberOf, tasks };
  const selectedTask = tasks.find((t) => t.id === selected) ?? null;

  const header = (
    <div className={cn("flex items-center gap-2", compact ? "px-3 py-2" : "px-4 py-3")}>
      {compact ? <ListTodo className="h-3.5 w-3.5 text-muted" /> : <KanbanSquare className="h-4 w-4 text-accent" />}
      <span className={cn("font-semibold", compact ? "text-xs" : "text-sm")}>Tasks</span>
      {visible.length > 0 && (
        <span className="text-[11px] text-muted">
          {done}/{visible.length}
        </span>
      )}
      {loading && <Spinner className="h-3 w-3 text-faint" />}
      <div className="ml-auto flex items-center gap-1">
        <Button size={compact ? "icon" : "sm"} variant={compact ? "ghost" : "primary"} onClick={() => setCreating(true)} title="New task">
          <Plus className="h-3.5 w-3.5" />
          {!compact && "New task"}
        </Button>
        {compact && (
          <Button size="icon" variant="ghost" onClick={() => setFullOpen(true)} title="Open board">
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </div>
  );

  const progress = visible.length > 0 && (
    <div className={cn(compact ? "px-3 pb-2" : "px-4 pb-3")}>
      <div className="flex h-1.5 overflow-hidden rounded-full bg-elev">
        {TASK_COLUMNS.map((c) => {
          const n = visible.filter((t) => t.status === c.status).length;
          if (!n || c.status === "todo") return null;
          return <div key={c.status} style={{ width: `${(n / visible.length) * 100}%`, background: c.color }} className="transition-all" title={`${c.label}: ${n}`} />;
        })}
      </div>
    </div>
  );

  const empty = (
    <Empty icon={<ListTodo className="h-7 w-7" />} title="No tasks yet">
      {thread?.mode === "team"
        ? "When you send a message in this team chat, the lead agent plans the work and creates tasks here, then assigns them to teammates who run in parallel."
        : "Switch this chat to Team mode and send a message: the lead agent will break the work into tasks and delegate them. You can also add tasks yourself."}
    </Empty>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      {progress}
      {error && <div className="mx-3 mb-2 rounded-md border border-err/30 bg-err/10 px-2 py-1 text-[11px] text-err">{error}</div>}
      {tasks.length === 0 && !loading ? (
        <div className="min-h-0 flex-1">{empty}</div>
      ) : compact ? (
        <CompactList tasks={tasks} {...ctx} onOpen={setSelected} />
      ) : (
        <Kanban tasks={tasks} {...ctx} onOpen={setSelected} onMove={moveTask} />
      )}

      <TaskDetail task={selectedTask} open={!!selectedTask} onClose={() => setSelected(null)} threadId={threadId} allTasks={tasks} numberOf={numberOf} onOpen={setSelected} />

      <Modal open={creating} onClose={() => setCreating(false)} title="New task" width={520}>
        <TaskCreateForm threadId={threadId} tasks={tasks} numberOf={numberOf} onDone={() => setCreating(false)} />
      </Modal>

      {compact && (
        <Modal open={fullOpen} onClose={() => setFullOpen(false)} width={Math.min(1400, window.innerWidth - 48)} title={thread?.title ? `Task board · ${thread.title}` : "Task board"}>
          <div className="-m-4 h-[72vh]">
            <TaskBoard threadId={threadId} />
          </div>
        </Modal>
      )}
    </div>
  );
}

interface Ctx {
  tasks: Task[];
  agentMap: Map<ID, AgentProfile>;
  numberOf: Map<ID, number>;
  onOpen(id: ID): void;
}

function CompactList({ tasks, agentMap, numberOf, onOpen }: Ctx) {
  const [showDone, setShowDone] = useState(true);
  const groups = COMPACT_ORDER.map((s) => ({ status: s, items: tasks.filter((t) => t.status === s) })).filter((g) => g.items.length);
  return (
    <div className="min-h-0 flex-1 overflow-auto px-2 pb-3">
      {groups.map((g) => {
        const meta = STATUS_META[g.status];
        const collapsible = g.status === "done" || g.status === "cancelled";
        const collapsed = collapsible && !showDone;
        return (
          <div key={g.status} className="mb-2">
            <button
              className="flex w-full items-center gap-1.5 px-1 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-faint hover:text-muted"
              onClick={() => collapsible && setShowDone((v) => !v)}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: meta.color }} />
              {meta.label}
              <span className="font-normal">{g.items.length}</span>
              {collapsible && <span className="ml-auto font-normal normal-case">{collapsed ? "show" : "hide"}</span>}
            </button>
            {!collapsed && (
              <div className="space-y-1">
                {g.items.map((t) => (
                  <TaskCard key={t.id} task={t} tasks={tasks} agentMap={agentMap} numberOf={numberOf} onOpen={onOpen} dense />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Kanban({ tasks, agentMap, numberOf, onOpen, onMove }: Ctx & { onMove(t: Task, s: TaskStatus): void }) {
  const [over, setOver] = useState<TaskStatus | null>(null);
  const [dragId, setDragId] = useState<ID | null>(null);
  const cancelled = tasks.filter((t) => t.status === "cancelled").length;

  const onDrop = (e: DragEvent, status: TaskStatus) => {
    e.preventDefault();
    setOver(null);
    const id = e.dataTransfer.getData("text/x-hipide-task") || dragId;
    const t = tasks.find((x) => x.id === id);
    if (t) onMove(t, status);
    setDragId(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 gap-2 overflow-x-auto px-4 pb-3">
        {TASK_COLUMNS.map((c) => {
          const items = tasks.filter((t) => t.status === c.status);
          return (
            <div
              key={c.status}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (over !== c.status) setOver(c.status);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver((o) => (o === c.status ? null : o));
              }}
              onDrop={(e) => onDrop(e, c.status)}
              className={cn(
                "flex w-64 min-w-[230px] shrink-0 flex-col rounded-xl border bg-panel/60 transition-colors",
                over === c.status ? "border-accent/60 bg-accent/5" : "border-line",
              )}
            >
              <div className="flex items-center gap-1.5 border-b border-line px-2.5 py-2">
                <span className="h-2 w-2 rounded-full" style={{ background: c.color }} />
                <span className="text-xs font-semibold">{c.label}</span>
                <span className="text-[11px] text-faint">{items.length}</span>
              </div>
              <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-1.5">
                {items.map((t) => (
                  <div
                    key={t.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/x-hipide-task", t.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDragId(t.id);
                    }}
                    onDragEnd={() => {
                      setDragId(null);
                      setOver(null);
                    }}
                    className={cn("cursor-grab active:cursor-grabbing", dragId === t.id && "opacity-40")}
                  >
                    <TaskCard task={t} tasks={tasks} agentMap={agentMap} numberOf={numberOf} onOpen={onOpen} />
                  </div>
                ))}
                {items.length === 0 && (
                  <div className={cn("rounded-lg border border-dashed px-2 py-4 text-center text-[11px] text-faint", over === c.status ? "border-accent/50" : "border-line")}>
                    Drop here
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {cancelled > 0 && <div className="px-4 pb-2 text-[11px] text-faint">{cancelled} cancelled task(s) hidden from the board</div>}
    </div>
  );
}

export function TaskCard({ task, tasks, agentMap, numberOf, onOpen, dense }: { task: Task; dense?: boolean } & Ctx) {
  const assignee = task.assigneeAgentId ? agentMap.get(task.assigneeAgentId) : undefined;
  const creator = task.createdByAgentId ? agentMap.get(task.createdByAgentId) : undefined;
  const pendingDeps = task.dependsOn.filter((d) => {
    const dep = tasks.find((t) => t.id === d);
    return dep && dep.status !== "done";
  });
  const subCount = tasks.filter((t) => t.parentTaskId === task.id).length;
  const meta = STATUS_META[task.status];
  const running = task.status === "in_progress";

  return (
    <button
      onClick={() => onOpen(task.id)}
      className={cn(
        "group block w-full rounded-lg border border-line bg-elev text-left transition-colors hover:border-accent/40 hover:bg-hover",
        dense ? "px-2 py-1.5" : "p-2.5",
        task.status === "cancelled" && "opacity-50",
      )}
    >
      <div className="flex items-start gap-1.5">
        {dense &&
          (running ? (
            <CircleDashed className="mt-0.5 h-3 w-3 shrink-0 animate-spin text-accent [animation-duration:3s]" />
          ) : (
            <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: meta.color }} />
          ))}
        <span className="shrink-0 font-mono text-[10.5px] text-faint">#{numberOf.get(task.id)}</span>
        <span className={cn("min-w-0 flex-1 text-[12px] font-medium leading-snug text-fg", dense ? "line-clamp-1" : "line-clamp-3", task.status === "cancelled" && "line-through")}>
          {task.title}
        </span>
        {assignee ? (
          <span title={assignee.name}>
            <AgentAvatar avatar={assignee.avatar} color={assignee.color} size={dense ? 16 : 18} />
          </span>
        ) : (
          <span className="shrink-0 rounded-full border border-dashed border-line text-[9px] text-faint" style={{ width: dense ? 16 : 18, height: dense ? 16 : 18 }} title="Unassigned" />
        )}
      </div>
      {!dense && task.description && <div className="mt-1 line-clamp-2 text-[11px] text-muted">{task.description}</div>}
      {(pendingDeps.length > 0 || subCount > 0 || (!dense && creator)) && (
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-faint">
          {pendingDeps.length > 0 && (
            <span className="inline-flex items-center gap-0.5 text-warn/80" title="Waiting on unfinished dependencies">
              <Link2 className="h-3 w-3" /> waits on {pendingDeps.map((d) => `#${numberOf.get(d) ?? "?"}`).join(", ")}
            </span>
          )}
          {subCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <GitBranch className="h-3 w-3" /> {subCount}
            </span>
          )}
          {!dense && creator && <span className="ml-auto">by {creator.name}</span>}
        </div>
      )}
      {task.result && (task.status === "done" || task.status === "review" || task.status === "failed") && (
        <div className={cn("mt-1 line-clamp-2 rounded bg-bg/50 px-1.5 py-1 text-[10.5px]", task.status === "failed" ? "text-err/80" : "text-muted")}>
          {task.result.replace(/[#*`>_]/g, "").slice(0, 240)}
        </div>
      )}
    </button>
  );
}

export default TaskBoard;
