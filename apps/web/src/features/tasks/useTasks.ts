import { useCallback, useEffect, useState } from "react";
import type { ID, Task, TaskStatus } from "@hipide/shared";
import { onReconnect, rpc, useEvent } from "@/lib/rpc";

export const TASK_COLUMNS: Array<{ status: TaskStatus; label: string; color: string }> = [
  { status: "todo", label: "To do", color: "#a0a3ab" },
  { status: "in_progress", label: "In progress", color: "#86a9d4" },
  { status: "blocked", label: "Blocked", color: "#f59e0b" },
  { status: "review", label: "Review", color: "#86a9d4" },
  { status: "done", label: "Done", color: "#22c55e" },
  { status: "failed", label: "Failed", color: "#ef4444" },
];

export const STATUS_META: Record<TaskStatus, { label: string; color: string }> = {
  ...(Object.fromEntries(TASK_COLUMNS.map((c) => [c.status, { label: c.label, color: c.color }])) as Record<TaskStatus, { label: string; color: string }>),
  cancelled: { label: "Cancelled", color: "#8a8d95" },
};

/** Live task list for a thread: tasks.list + task.updated events, refetched on reconnect. */
export function useTasks(threadId: ID | null) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!threadId) {
      setTasks([]);
      return;
    }
    setLoading(true);
    rpc("tasks.list", { threadId })
      .then((t) => {
        setTasks(t);
        setError(null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [threadId]);

  useEffect(() => {
    setTasks([]);
    load();
  }, [load]);

  useEffect(() => onReconnect(load), [load]);

  useEvent("task.updated", (t) => {
    if (t.threadId !== threadId) return;
    setTasks((cur) => {
      const i = cur.findIndex((x) => x.id === t.id);
      if (i === -1) return [...cur, t];
      const next = cur.slice();
      next[i] = t;
      return next;
    });
  });

  /** optimistic local patch (the server's task.updated event will confirm) */
  const patchLocal = useCallback((id: ID, patch: Partial<Task>) => {
    setTasks((cur) => cur.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  const sorted = [...tasks].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  return { tasks: sorted, loading, error, reload: load, patchLocal };
}
