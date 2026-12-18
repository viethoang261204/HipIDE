import { Bot, FolderGit2, FolderOpen, ListTodo, X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/components/ui";
import { useApp, type RightPanel as RightPanelId } from "@/stores/app";
import { useApprovals, useRuns } from "@/stores/data";
import { AgentsPanel } from "@/features/agents/AgentsPanel";
import { TaskBoard } from "@/features/tasks/TaskBoard";
import { FileExplorer } from "@/features/editor/FileExplorer";
import { GitPanel } from "@/features/git/GitPanel";
import { IconButton, MOD } from "./bits";
import { useShell } from "./shellStore";

type Tab = Exclude<RightPanelId, null>;

const TABS: Array<{ id: Tab; label: string; icon: ReactNode }> = [
  { id: "agents", label: "Agents", icon: <Bot size={13} /> },
  { id: "tasks", label: "Tasks", icon: <ListTodo size={13} /> },
  { id: "files", label: "Files", icon: <FolderOpen size={13} /> },
  { id: "git", label: "Git", icon: <FolderGit2 size={13} /> },
];

export function RightPanel({ tab }: { tab: Tab }) {
  const threadId = useApp((s) => s.threadId);
  const runs = useRuns(threadId ?? null);
  const approvals = useApprovals(threadId ?? null);
  const activeRuns = runs.filter((r) => r.status === "running" || r.status === "queued" || r.status === "waiting-approval").length;

  const select = (t: Tab) => {
    useApp.getState().setRightPanel(t);
    useShell.getState().setLastRightPanel(t);
  };

  return (
    <div className="flex h-full min-w-0 flex-col bg-panel">
      <div className="flex h-11 shrink-0 items-center gap-0.5 border-b border-line px-1.5">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => select(t.id)}
            className={cn(
              "relative flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium transition-colors",
              tab === t.id ? "bg-hover text-fg" : "text-muted hover:bg-hover/60 hover:text-fg",
            )}
          >
            {t.icon}
            {t.label}
            {t.id === "agents" && (activeRuns > 0 || approvals.length > 0) && (
              <span
                className={cn(
                  "ml-0.5 rounded px-1 text-[10px] font-semibold",
                  approvals.length > 0 ? "bg-warn/15 text-warn" : "bg-accent-2/15 text-accent-2",
                )}
              >
                {approvals.length > 0 ? approvals.length : activeRuns}
              </span>
            )}
          </button>
        ))}
        <div className="flex-1" />
        <IconButton title={`Close panel (${MOD}+Alt+B)`} onClick={() => useApp.getState().setRightPanel(null)}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === "agents" && <AgentsPanel threadId={threadId} />}
        {tab === "tasks" && <TaskBoard threadId={threadId} compact />}
        {tab === "files" && <FileExplorer />}
        {tab === "git" && <GitPanel />}
      </div>
    </div>
  );
}
