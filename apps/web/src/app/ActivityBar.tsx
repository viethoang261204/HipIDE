import type { ReactNode } from "react";
import { Blocks, Bot, ChartColumn, Files, GitBranch, ListTodo, MessagesSquare, Search, Settings } from "lucide-react";
import { cn } from "@/components/ui";
import { useApp, type SidePanel } from "@/stores/app";
import { useApprovals, useRuns } from "@/stores/data";
import { useGitStatusStore } from "@/features/editor/gitStatus";
import { AgentsPanel } from "@/features/agents/AgentsPanel";
import { TaskBoard } from "@/features/tasks/TaskBoard";
import { FileExplorer } from "@/features/editor/FileExplorer";
import { FindInFiles } from "@/features/editor/FindInFiles";
import { GitPanel } from "@/features/git/GitPanel";
import { ExtensionsPanel } from "@/features/extensions/ExtensionsPanel";
import { ChatList } from "./Sidebar";

const ITEMS: Array<{ id: SidePanel; label: string; icon: ReactNode; keys?: string }> = [
  { id: "chats", label: "Chats", icon: <MessagesSquare size={22} strokeWidth={1.5} /> },
  { id: "files", label: "Explorer", icon: <Files size={22} strokeWidth={1.5} />, keys: "Ctrl+Shift+E" },
  { id: "search", label: "Search", icon: <Search size={22} strokeWidth={1.5} />, keys: "Ctrl+Shift+F" },
  { id: "git", label: "Source control", icon: <GitBranch size={22} strokeWidth={1.5} />, keys: "Ctrl+Shift+G" },
  { id: "tasks", label: "Tasks", icon: <ListTodo size={22} strokeWidth={1.5} /> },
  { id: "agents", label: "Agents", icon: <Bot size={22} strokeWidth={1.5} /> },
  { id: "extensions", label: "Extensions", icon: <Blocks size={22} strokeWidth={1.5} />, keys: "Ctrl+Shift+X" },
];

const isActive = (s: string) => s === "running" || s === "queued" || s === "waiting-approval";

export function ActivityBar() {
  const side = useApp((s) => s.side);
  const open = useApp((s) => s.sidebarOpen);
  const view = useApp((s) => s.view);
  const tab = useApp((s) => s.settingsTab);
  const approvals = useApprovals().length;
  const running = useRuns().filter((r) => isActive(r.status)).length;
  const changes = useGitStatusStore((s) => Object.keys(s.files).length);

  const pick = (id: SidePanel) => {
    const app = useApp.getState();
    if (app.side === id && app.sidebarOpen) app.toggleSidebar(false);
    else {
      app.openSide(id);
      if (id === "files") app.setView("editor");
    }
  };
  const badge = (id: SidePanel): { n: number; warn?: boolean } | null => {
    if (id === "chats" && approvals) return { n: approvals, warn: true };
    if (id === "agents" && running) return { n: running };
    if (id === "git" && changes) return { n: changes };
    return null;
  };

  return (
    <nav aria-label="Activity bar" className="flex w-12 shrink-0 flex-col items-center border-r border-line bg-panel">
      {ITEMS.map((it) => (
        <Item key={it.id} label={it.keys ? `${it.label} (${it.keys})` : it.label} active={open && side === it.id} badge={badge(it.id)} onClick={() => pick(it.id)}>
          {it.icon}
        </Item>
      ))}
      <div className="flex-1" />
      <Item label="Usage" active={view === "settings" && tab === "usage"} onClick={() => useApp.getState().openSettings("usage")}>
        <ChartColumn size={22} strokeWidth={1.5} />
      </Item>
      <Item
        label="Settings (Ctrl+,)"
        active={view === "settings" && tab !== "usage"}
        onClick={() => useApp.getState().openSettings(tab === "usage" ? "accounts" : undefined)}
      >
        <Settings size={22} strokeWidth={1.5} />
      </Item>
    </nav>
  );
}

function Item({ label, active, badge, onClick, children }: { label: string; active: boolean; badge?: { n: number; warn?: boolean } | null; onClick: () => void; children: ReactNode }) {
  return (
    <button title={label} aria-label={label} aria-pressed={active} onClick={onClick} className={cn("relative flex h-12 w-full items-center justify-center", active ? "text-fg" : "text-faint hover:text-fg")}>
      {active && <span className="absolute inset-y-0 left-0 w-0.5 bg-clay" />}
      {children}
      {badge && (
        <span className={cn("absolute bottom-2 right-1.5 min-w-4 rounded-full px-1 text-center text-[9.5px] font-semibold leading-4", badge.warn ? "bg-warn text-black" : "bg-accent text-on-accent")}>
          {badge.n > 99 ? "99+" : badge.n}
        </span>
      )}
    </button>
  );
}

export function SideBar() {
  const side = useApp((s) => s.side);
  const threadId = useApp((s) => s.threadId);
  const projectId = useApp((s) => s.projectId);
  return (
    <aside className="flex h-full min-w-0 flex-col bg-panel">
      <div className="flex h-[35px] shrink-0 items-center px-4 text-[12px] text-muted">{ITEMS.find((i) => i.id === side)?.label}</div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {side === "chats" && <ChatList />}
        {side === "files" && <FileExplorer />}
        {side === "search" && (projectId ? <FindInFiles key={projectId} projectId={projectId} /> : <p className="px-4 text-[12.5px] text-muted">Mở một thư mục để tìm trong file.</p>)}
        {side === "git" && <GitPanel />}
        {side === "tasks" && <TaskBoard threadId={threadId} compact />}
        {side === "extensions" && <ExtensionsPanel />}
        {side === "agents" && <AgentsPanel threadId={threadId} />}
      </div>
    </aside>
  );
}
