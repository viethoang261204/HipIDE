import { useState } from "react";
import type { ID, Task } from "@hipide/shared";
import { Button, Input, Label, Select, Textarea, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useAgents, useThread } from "@/stores/data";

export function useAssignableAgents(threadId: ID | null) {
  const thread = useThread(threadId);
  const agents = (useAgents() ?? []).filter((a) => a.enabled);
  const inThread = new Set(thread?.participantAgentIds ?? []);
  return [...agents].sort((a, b) => Number(inThread.has(b.id)) - Number(inThread.has(a.id)) || a.name.localeCompare(b.name)).map((a) => ({ agent: a, inThread: inThread.has(a.id) }));
}

export function TaskCreateForm({ threadId, tasks, numberOf, onDone }: { threadId: ID; tasks: Task[]; numberOf: Map<ID, number>; onDone(): void }) {
  const agents = useAssignableAgents(threadId);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState<ID | "">("");
  const [deps, setDeps] = useState<ID[]>([]);
  const [busy, setBusy] = useState(false);
  const candidates = tasks.filter((t) => t.status !== "cancelled");

  const submit = async () => {
    if (!title.trim()) {
      toast.error("Title is required");
      return;
    }
    setBusy(true);
    try {
      await rpc("tasks.create", { threadId, title: title.trim(), description: description.trim(), assigneeAgentId: assignee || null, dependsOn: deps });
      toast.success("Task created");
      onDone();
    } catch (e) {
      toast.error("Could not create task", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div>
        <Label>Title</Label>
        <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Implement login page" />
      </div>
      <div>
        <Label hint="Acceptance criteria, files, context… (markdown)">Description</Label>
        <Textarea
          rows={5}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          }}
        />
      </div>
      <div>
        <Label hint="Assigned agents pick up the task automatically when the team runs">Assignee</Label>
        <Select className="w-full" value={assignee} onChange={(e) => setAssignee(e.target.value)}>
          <option value="">Unassigned (lead decides)</option>
          {agents.map(({ agent, inThread }) => (
            <option key={agent.id} value={agent.id}>
              {agent.avatar} {agent.name}
              {inThread ? "" : " (not in thread)"}
            </option>
          ))}
        </Select>
      </div>
      {candidates.length > 0 && (
        <div>
          <Label hint="This task waits until these are done">Depends on</Label>
          <div className="max-h-36 space-y-0.5 overflow-auto rounded-lg border border-line bg-elev p-1">
            {candidates.map((t) => {
              const on = deps.includes(t.id);
              return (
                <button
                  type="button"
                  key={t.id}
                  onClick={() => setDeps((d) => (on ? d.filter((x) => x !== t.id) : [...d, t.id]))}
                  className={cn("flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-hover", on && "bg-accent/10")}
                >
                  <input type="checkbox" readOnly checked={on} className="accent-[var(--color-accent)]" />
                  <span className="font-mono text-[10.5px] text-faint">#{numberOf.get(t.id)}</span>
                  <span className="truncate">{t.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={busy}>
          Create task
        </Button>
      </div>
    </form>
  );
}
