import { useEffect, useRef, useState } from "react";
import {
  Code2,
  Command as CommandIcon,
  MessageSquare,
  PanelBottom,
  PanelLeftOpen,
  PanelRight,
  Settings as SettingsIcon,
  Square,
  User,
  Users,
} from "lucide-react";
import type { Thread } from "@hipide/shared";
import { Badge, Tabs, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useApp, type MainView } from "@/stores/app";
import { useAgents, useApprovals, useProject, useThread } from "@/stores/data";
import { updateThread } from "@/lib/actions";
import { useChatStore } from "@/features/chat/store";
import { fmtUsage } from "@/features/chat/utils";
import { AvatarStack, IconButton, Kbd, MOD, StatusDot, statusLabel } from "./bits";
import { useShell } from "./shellStore";

export function TopBar() {
  const view = useApp((s) => s.view);
  const threadId = useApp((s) => s.threadId);
  const projectId = useApp((s) => s.projectId);
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const bottomOpen = useApp((s) => s.bottomPanelOpen);
  const rightPanel = useVisibleRightPanel();
  const thread = useThread(threadId);
  const project = useProject(projectId);

  return (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-panel/60 px-2">
      {!sidebarOpen && (
        <IconButton title={`Show sidebar (${MOD}+B)`} onClick={() => useApp.getState().toggleSidebar(true)}>
          <PanelLeftOpen size={15} />
        </IconButton>
      )}

      <div className="flex min-w-0 flex-1 items-center gap-2 pl-1">
        {view === "settings" ? (
          <Crumb icon={<SettingsIcon size={14} />} title="Settings" />
        ) : view === "editor" ? (
          <Crumb icon={<Code2 size={14} />} title={project?.name ?? "Editor"} sub={project?.rootPath} />
        ) : thread ? (
          <ThreadHeader thread={thread} />
        ) : (
          <Crumb icon={<MessageSquare size={14} />} title="New chat" sub={project?.name} />
        )}
      </div>

      <Tabs<Exclude<MainView, "settings">>
        value={view === "editor" ? "editor" : "chat"}
        onChange={(v) => useApp.getState().setView(v)}
        items={[
          { value: "chat", label: <span className="flex items-center gap-1.5"><MessageSquare size={12} /><span className="hidden lg:inline">Chat</span></span> },
          { value: "editor", label: <span className="flex items-center gap-1.5"><Code2 size={12} /><span className="hidden lg:inline">Editor</span></span> },
        ]}
      />

      <div className="mx-1 h-5 w-px bg-line" />

      <IconButton title={`Terminal (${MOD}+J)`} active={bottomOpen} onClick={() => useApp.getState().toggleBottomPanel()}>
        <PanelBottom size={15} />
      </IconButton>
      <IconButton title={`Side panel (${MOD}+Alt+B)`} active={!!rightPanel} onClick={toggleRightPanel}>
        <PanelRight size={15} />
      </IconButton>
      <button
        onClick={() => useApp.getState().setCommandPalette(true)}
        title="Command palette"
        className="ml-1 hidden h-7 shrink-0 items-center gap-2 rounded-lg bg-elev px-2 lg:pr-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-fg md:flex"
      >
        <CommandIcon size={13} />
        <span className="hidden xl:inline">Commands</span>
        <span className="hidden gap-0.5 lg:flex">
          <Kbd>{MOD}</Kbd>
          <Kbd>K</Kbd>
        </span>
      </button>
    </header>
  );
}

/** Agents and tasks belong to a chat: without one (or in settings) those panels would only show an empty state. */
function visibleRightPanel(s: ReturnType<typeof useApp.getState>) {
  const needsThread = s.rightPanel === "agents" || s.rightPanel === "tasks";
  return s.view === "settings" || (needsThread && !s.threadId) ? null : s.rightPanel;
}

export const useVisibleRightPanel = () => useApp(visibleRightPanel);

export function toggleRightPanel() {
  const app = useApp.getState();
  if (visibleRightPanel(app)) return app.setRightPanel(null);
  const last = useShell.getState().lastRightPanel;
  app.setRightPanel(app.threadId || last === "files" || last === "git" ? last : "files");
}

function Crumb({ icon, title, sub }: { icon: React.ReactNode; title: string; sub?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="text-muted">{icon}</span>
      <span className="truncate text-[13px] font-semibold">{title}</span>
      {sub && <span className="hidden truncate text-[11.5px] text-faint lg:inline">{sub}</span>}
    </div>
  );
}

function ThreadHeader({ thread }: { thread: Thread }) {
  const agents = useAgents();
  const approvals = useApprovals(thread.id);
  const participants = agents.filter((a) => thread.participantAgentIds.includes(a.id));
  const lead = agents.find((a) => a.id === thread.leadAgentId);
  const usage = useChatStore((s) => {
    const td = s.threads[thread.id];
    if (!td) return "";
    let i = 0;
    let o = 0;
    let c: number | undefined;
    for (const id of td.ids) {
      const u = td.byId[id]!.usage;
      if (!u) continue;
      i += u.inputTokens || 0;
      o += u.outputTokens || 0;
      if (u.costUsd != null) c = (c ?? 0) + u.costUsd;
    }
    return i || o ? (fmtUsage({ inputTokens: i, outputTokens: o, costUsd: c }) ?? "") : "";
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(thread.title);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      setDraft(thread.title);
      requestAnimationFrame(() => inputRef.current?.select());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const commit = () => {
    setEditing(false);
    const v = draft.trim();
    if (v && v !== thread.title) void updateThread(thread.id, { title: v });
  };

  const running = thread.status === "running" || thread.status === "waiting-approval";

  return (
    <div className="flex min-w-0 items-center gap-2">
      {editing ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") setEditing(false);
          }}
          className="h-7 w-[min(360px,40vw)] rounded-md border border-accent bg-elev px-2 text-[13px] font-semibold text-fg outline-none"
        />
      ) : (
        <button
          onClick={() => setEditing(true)}
          title="Rename chat"
          className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-[13px] font-semibold hover:bg-hover"
        >
          {thread.title || "Untitled chat"}
        </button>
      )}
      <button
        type="button"
        className="shrink-0"
        onClick={() => void updateThread(thread.id, { mode: thread.mode === "team" ? "solo" : "team" })}
        title={thread.mode === "team" ? "Team: the lead plans and delegates. Click for solo" : "Solo: one agent answers. Click for team"}
      >
        <Badge tone={thread.mode === "team" ? "accent" : "default"}>
          {thread.mode === "team" ? <Users size={11} /> : <User size={11} />}
          {thread.mode === "team" ? "Team" : "Solo"}
        </Badge>
      </button>
      {participants.length > 0 && (
        <button type="button" onClick={() => useApp.getState().setRightPanel("agents")} className="hidden shrink-0 sm:block" title={participants.map((a) => a.name + (a.id === lead?.id ? " (lead)" : "")).join(", ")}>
          <AvatarStack agents={participants} size={20} max={5} />
        </button>
      )}
      {usage && <span className="hidden shrink-0 font-mono text-[10.5px] text-faint xl:inline">{usage}</span>}
      {thread.status !== "idle" && (
        <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted">
          <StatusDot status={thread.status} />
          <span className="hidden lg:inline">{statusLabel(thread.status)}</span>
        </span>
      )}
      {approvals.length > 0 && (
        <Badge tone="warn" className="shrink-0">
          {approvals.length} pending
        </Badge>
      )}
      {running && (
        <button
          onClick={() =>
            rpc("chat.stop", { threadId: thread.id }).catch((e) => toast.error("Could not stop", { description: String(e?.message ?? e) }))
          }
          className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-line px-1.5 text-[11.5px] text-muted hover:border-err/40 hover:text-err"
          title="Stop all agents in this chat"
        >
          <Square size={10} className={cn("fill-current")} />
          Stop
        </button>
      )}
    </div>
  );
}
