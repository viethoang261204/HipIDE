import { useEffect, useState } from "react";
import type { ID, RpcParams, Task, TaskStatus } from "@hipide/shared";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Ban, Check, GitBranch, Link2, Pencil, X } from "lucide-react";
import { AgentAvatar, Badge, Button, Input, Select, Textarea, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useAgents } from "@/stores/data";
import { STATUS_META } from "./useTasks";
import { useAssignableAgents } from "./TaskCreateForm";

const ALL_STATUSES: TaskStatus[] = ["todo", "in_progress", "blocked", "review", "done", "failed", "cancelled"];

export const markdownClass =
  "text-[12.5px] leading-relaxed text-fg [&_a]:text-accent [&_a]:underline [&_code]:rounded [&_code]:bg-bg [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11.5px] [&_h1]:mt-3 [&_h1]:text-sm [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:text-[13px] [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1.5 [&_pre]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-line [&_pre]:bg-bg [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-2 [&_td]:border [&_td]:border-line [&_td]:px-1.5 [&_th]:border [&_th]:border-line [&_th]:px-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-2 [&_blockquote]:text-muted";

export function TaskDetail({
  task,
  open,
  onClose,
  threadId,
  allTasks,
  numberOf,
  onOpen,
}: {
  task: Task | null;
  open: boolean;
  onClose(): void;
  threadId: ID;
  allTasks: Task[];
  numberOf: Map<ID, number>;
  onOpen(id: ID): void;
}) {
  const agents = useAgents() ?? [];
  const assignable = useAssignableAgents(threadId);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [desc, setDesc] = useState("");
  const [busy, setBusy] = useState(false);
  const [depPicker, setDepPicker] = useState(false);

  useEffect(() => {
    setEditing(false);
    setDepPicker(false);
    if (task) {
      setTitle(task.title);
      setDesc(task.description);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id]);

  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === "Escape" && !editing && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open, editing, onClose]);

  if (!open || !task) return null;

  const update = async (patch: RpcParams<"tasks.update">["patch"], okMsg?: string) => {
    setBusy(true);
    try {
      await rpc("tasks.update", { id: task.id, patch });
      if (okMsg) toast.success(okMsg);
      return true;
    } catch (e) {
      toast.error("Could not update task", { description: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const assignee = agents.find((a) => a.id === task.assigneeAgentId);
  const creator = agents.find((a) => a.id === task.createdByAgentId);
  const parent = task.parentTaskId ? allTasks.find((t) => t.id === task.parentTaskId) : undefined;
  const subtasks = allTasks.filter((t) => t.parentTaskId === task.id);
  const deps = task.dependsOn.map((d) => allTasks.find((t) => t.id === d)).filter((t): t is Task => !!t);
  const depCandidates = allTasks.filter((t) => t.id !== task.id && !task.dependsOn.includes(t.id) && t.status !== "cancelled");
  const meta = STATUS_META[task.status];

  const TaskLink = ({ t }: { t: Task }) => (
    <button onClick={() => onOpen(t.id)} className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-hover">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: STATUS_META[t.status].color }} />
      <span className="font-mono text-[10.5px] text-faint">#{numberOf.get(t.id)}</span>
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      <span className="text-[10.5px] text-faint">{STATUS_META[t.status].label}</span>
    </button>
  );

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onMouseDown={onClose}>
      <div className="flex h-full w-[460px] max-w-full flex-col border-l border-line bg-panel shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-start gap-2 border-b border-line px-4 py-3">
          <span className="mt-0.5 font-mono text-xs text-faint">#{numberOf.get(task.id)}</span>
          {editing ? (
            <Input value={title} onChange={(e) => setTitle(e.target.value)} className="flex-1" autoFocus />
          ) : (
            <div className="min-w-0 flex-1 text-sm font-semibold leading-snug">{task.title}</div>
          )}
          <Button size="icon" variant="ghost" onClick={onClose} title="Close">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 py-3">
          <div className="grid grid-cols-[80px_1fr] items-center gap-x-3 gap-y-2 text-xs">
            <span className="text-muted">Status</span>
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full" style={{ background: meta.color }} />
              <Select className="h-7 flex-1 text-xs" value={task.status} disabled={busy} onChange={(e) => update({ status: e.target.value as TaskStatus })}>
                {ALL_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {STATUS_META[s].label}
                  </option>
                ))}
              </Select>
            </div>
            <span className="text-muted">Assignee</span>
            <div className="flex items-center gap-2">
              {assignee ? <AgentAvatar avatar={assignee.avatar} color={assignee.color} size={20} /> : <span className="h-5 w-5 rounded-full border border-dashed border-line" />}
              <Select
                className="h-7 flex-1 text-xs"
                value={task.assigneeAgentId ?? ""}
                disabled={busy}
                onChange={(e) => update({ assigneeAgentId: e.target.value || null }, "Reassigned")}
              >
                <option value="">Unassigned</option>
                {assignable.map(({ agent, inThread }) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.avatar} {agent.name}
                    {inThread ? "" : " (not in thread)"}
                  </option>
                ))}
                {assignee && !assignable.some((x) => x.agent.id === assignee.id) && <option value={assignee.id}>{assignee.name}</option>}
              </Select>
            </div>
            <span className="text-muted">Created</span>
            <span className="text-fg">
              {creator ? (
                <span className="inline-flex items-center gap-1">
                  <AgentAvatar avatar={creator.avatar} color={creator.color} size={14} /> {creator.name}
                </span>
              ) : (
                "You"
              )}{" "}
              <span className="text-faint">· {new Date(task.createdAt).toLocaleString()}</span>
            </span>
            {parent && (
              <>
                <span className="text-muted">Parent</span>
                <TaskLink t={parent} />
              </>
            )}
          </div>

          <section>
            <div className="mb-1 flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wide text-faint">Description</span>
              {!editing && (
                <button className="ml-auto text-faint hover:text-fg" onClick={() => setEditing(true)} title="Edit">
                  <Pencil className="h-3 w-3" />
                </button>
              )}
            </div>
            {editing ? (
              <div className="space-y-2">
                <Textarea rows={8} value={desc} onChange={(e) => setDesc(e.target.value)} className="font-mono text-[12px]" />
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditing(false);
                      setTitle(task.title);
                      setDesc(task.description);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busy}
                    onClick={async () => {
                      if (!title.trim()) return toast.error("Title is required");
                      if (await update({ title: title.trim(), description: desc })) setEditing(false);
                    }}
                  >
                    Save
                  </Button>
                </div>
              </div>
            ) : task.description ? (
              <div className={markdownClass}>
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{task.description}</ReactMarkdown>
              </div>
            ) : (
              <div className="text-xs text-faint">No description.</div>
            )}
          </section>

          {task.result && (
            <section>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">Result</div>
              <div className={cn("rounded-lg border bg-elev/60 p-2.5", task.status === "failed" ? "border-err/30" : "border-line")}>
                <div className={markdownClass}>
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{task.result}</ReactMarkdown>
                </div>
              </div>
            </section>
          )}

          <section>
            <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">
              <Link2 className="h-3 w-3" /> Depends on
              <button className="ml-auto font-normal normal-case text-faint hover:text-fg" onClick={() => setDepPicker((v) => !v)}>
                {depPicker ? "done" : "edit"}
              </button>
            </div>
            {deps.length === 0 && !depPicker && <div className="text-xs text-faint">No dependencies.</div>}
            <div className="space-y-0.5">
              {deps.map((d) => (
                <div key={d.id} className="flex items-center">
                  <div className="min-w-0 flex-1">
                    <TaskLink t={d} />
                  </div>
                  {depPicker && (
                    <button className="p-1 text-faint hover:text-err" onClick={() => update({ dependsOn: task.dependsOn.filter((x) => x !== d.id) })}>
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            {depPicker && depCandidates.length > 0 && (
              <Select className="mt-1 h-7 w-full text-xs" value="" onChange={(e) => e.target.value && update({ dependsOn: [...task.dependsOn, e.target.value] })}>
                <option value="">+ Add dependency…</option>
                {depCandidates.map((t) => (
                  <option key={t.id} value={t.id}>
                    #{numberOf.get(t.id)} {t.title}
                  </option>
                ))}
              </Select>
            )}
          </section>

          {subtasks.length > 0 && (
            <section>
              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-faint">
                <GitBranch className="h-3 w-3" /> Sub-tasks
                <Badge className="ml-1">
                  {subtasks.filter((s) => s.status === "done").length}/{subtasks.length}
                </Badge>
              </div>
              <div className="space-y-0.5">
                {subtasks.map((s) => (
                  <TaskLink key={s.id} t={s} />
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-line px-4 py-2.5">
          {task.status !== "cancelled" && task.status !== "done" && (
            <Button size="sm" variant="danger" disabled={busy} onClick={() => update({ status: "cancelled" }, "Task cancelled")}>
              <Ban className="h-3.5 w-3.5" /> Cancel task
            </Button>
          )}
          {task.status === "cancelled" && (
            <Button size="sm" disabled={busy} onClick={() => update({ status: "todo" }, "Task reopened")}>
              Reopen
            </Button>
          )}
          <span className="ml-auto text-[10.5px] text-faint">Updated {new Date(task.updatedAt).toLocaleTimeString()}</span>
          {task.status !== "done" && task.status !== "cancelled" && (
            <Button size="sm" variant="primary" disabled={busy} onClick={() => update({ status: "done" }, "Marked done")}>
              <Check className="h-3.5 w-3.5" /> Mark done
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
