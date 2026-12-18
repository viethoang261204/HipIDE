import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  FolderOpen,
  FolderPlus,
  Monitor,
  Moon,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings as SettingsIcon,
  Sun,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type { ID, Project, Settings, Thread } from "@hipide/shared";
import { Spinner, cn } from "@/components/ui";
import { useConnState } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore, useApprovals, useDataLoaded, useProject, useProjects, useSettings, useThreads } from "@/stores/data";
import { openThread, removeThread, updateThread } from "@/lib/actions";
import { dayBucket, shortPath, shortTime } from "@/lib/format";
import { toast } from "sonner";
import { ConfirmDialog, IconButton, Kbd, MOD, MenuItem, Popover, StatusDot } from "./bits";
import { Logo } from "./Logo";
import { useShell } from "./shellStore";

export function Sidebar() {
  const projectId = useApp((s) => s.projectId);
  const threads = useThreads(projectId);
  const loaded = useDataLoaded();
  const [query, setQuery] = useState("");
  const openNewThread = useShell((s) => s.openNewThread);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? threads.filter((t) => t.title.toLowerCase().includes(q)) : threads;
  }, [threads, query]);

  const groups = useMemo(() => {
    const now = Date.now();
    const g: Record<"pinned" | "today" | "yesterday" | "week" | "earlier", Thread[]> = { pinned: [], today: [], yesterday: [], week: [], earlier: [] };
    for (const t of filtered) {
      if (t.pinned) g.pinned.push(t);
      else g[dayBucket(t.updatedAt, now)].push(t);
    }
    return g;
  }, [filtered]);

  return (
    <aside className="flex h-full min-w-0 flex-col bg-panel">
      {/* brand */}
      <div className="flex h-11 shrink-0 items-center gap-2 px-3">
        <Logo size={22} />
        <span className="text-[14px] font-semibold tracking-tight">
          Hip<span className="text-gradient">IDE</span>
        </span>
        <div className="flex-1" />
        <IconButton title={`Hide sidebar (${MOD}+B)`} onClick={() => useApp.getState().toggleSidebar(false)}>
          <PanelLeftClose size={15} />
        </IconButton>
      </div>

      <div className="flex flex-col gap-2 px-2 pb-2">
        <ProjectSwitcher />
        <button
          onClick={() => openNewThread("solo")}
          className="group flex h-8 items-center gap-2 rounded-lg gradient-accent px-2.5 text-[13px] font-medium text-white shadow-lg shadow-accent/20 transition hover:brightness-110"
        >
          <Plus size={15} />
          New chat
          <span className="flex-1" />
          <span className="rounded bg-white/15 px-1 text-[10px] font-medium text-white/80">{MOD}+N</span>
        </button>
        <div className="relative">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setQuery("")}
            placeholder="Search chats…"
            className="h-7 w-full rounded-lg border border-transparent bg-elev pl-7 pr-7 text-[12px] text-fg placeholder:text-faint outline-none transition focus:border-line"
          />
          {query && (
            <button className="absolute right-2 top-1/2 -translate-y-1/2 text-faint hover:text-fg" onClick={() => setQuery("")}>
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!loaded ? (
          <div className="flex flex-col gap-1.5 px-1 pt-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-7 animate-pulse rounded-md bg-elev" style={{ opacity: 1 - i * 0.13 }} />
            ))}
          </div>
        ) : !projectId ? null : filtered.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-muted">
            {query ? (
              <>No chats match “{query}”.</>
            ) : (
              <>
                <div className="mb-1 font-medium text-fg">No chats yet</div>
                Start one with <Kbd>{MOD}</Kbd> <Kbd>N</Kbd>
              </>
            )}
          </div>
        ) : (
          <>
            <ThreadGroup label="Pinned" threads={groups.pinned} />
            <ThreadGroup label="Today" threads={groups.today} />
            <ThreadGroup label="Yesterday" threads={groups.yesterday} />
            <ThreadGroup label="Previous 7 days" threads={groups.week} />
            <ThreadGroup label="Earlier" threads={groups.earlier} />
          </>
        )}
      </div>

      <SidebarFooter />
    </aside>
  );
}

function ThreadGroup({ label, threads }: { label: string; threads: Thread[] }) {
  if (!threads.length) return null;
  return (
    <div className="mb-2">
      <div className="px-2 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-faint">{label}</div>
      <div className="flex flex-col gap-px">
        {threads.map((t) => (
          <ThreadRow key={t.id} thread={t} />
        ))}
      </div>
    </div>
  );
}

const ThreadRow = memo(function ThreadRow({ thread: t }: { thread: Thread }) {
  const active = useApp((s) => s.threadId === t.id && s.view === "chat");
  const seenAt = useShell((s) => s.seen[t.id]);
  const approvals = useApprovals(t.id);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(t.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      setDraft(t.title);
      requestAnimationFrame(() => inputRef.current?.select());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const unread = !active && seenAt != null && t.updatedAt > seenAt;
  const commit = () => {
    setEditing(false);
    const v = draft.trim();
    if (v && v !== t.title) void updateThread(t.id, { title: v });
  };

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        onClick={() => !editing && openThread(t.id)}
        onKeyDown={(e) => {
          if (editing) return;
          if (e.key === "Enter") openThread(t.id);
          if (e.key === "F2") setEditing(true);
        }}
        onDoubleClick={() => setEditing(true)}
        className={cn(
          "group relative flex h-8 cursor-pointer items-center gap-2 rounded-lg px-2 text-[13px] outline-none transition-colors",
          active ? "bg-hover text-fg" : "text-muted hover:bg-hover/60 hover:text-fg",
          "focus-visible:ring-1 focus-visible:ring-accent/50",
        )}
      >
        {active && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full gradient-accent" />}
        <span className="flex w-3.5 shrink-0 items-center justify-center">
          {t.status !== "idle" ? (
            <StatusDot status={t.status} />
          ) : t.mode === "team" ? (
            <Users size={12} className="text-faint" />
          ) : unread ? (
            <span className="h-1.5 w-1.5 rounded-full bg-accent" />
          ) : (
            <span className="h-1 w-1 rounded-full bg-faint/50" />
          )}
        </span>
        {editing ? (
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={commit}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setEditing(false);
            }}
            className="h-6 min-w-0 flex-1 rounded border border-accent bg-elev px-1.5 text-[13px] text-fg outline-none"
          />
        ) : (
          <span className={cn("min-w-0 flex-1 truncate", unread && "font-semibold text-fg")}>{t.title || "Untitled chat"}</span>
        )}
        {!editing && (
          <>
            {approvals.length > 0 && (
              <span className="shrink-0 rounded bg-warn/15 px-1 text-[10px] font-semibold text-warn group-hover:hidden" title="Pending approvals">
                {approvals.length}
              </span>
            )}
            <span className="shrink-0 text-[10.5px] text-faint group-hover:hidden">{shortTime(t.updatedAt)}</span>
            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex" onClick={(e) => e.stopPropagation()}>
              <RowAction title={t.pinned ? "Unpin" : "Pin"} onClick={() => updateThread(t.id, { pinned: !t.pinned })}>
                {t.pinned ? <PinOff size={12} /> : <Pin size={12} />}
              </RowAction>
              <RowAction title="Rename (F2)" onClick={() => setEditing(true)}>
                <Pencil size={12} />
              </RowAction>
              <RowAction
                title="Archive"
                onClick={async () => {
                  const r = await updateThread(t.id, { archived: true });
                  if (r) {
                    dataStore.removeThread(t.id);
                    toast("Chat archived", { action: { label: "Undo", onClick: () => void updateThread(t.id, { archived: false }) } });
                  }
                }}
              >
                <Archive size={12} />
              </RowAction>
              <RowAction title="Delete" danger onClick={() => setConfirmDelete(true)}>
                <Trash2 size={12} />
              </RowAction>
            </div>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        danger
        title="Delete chat?"
        confirmLabel="Delete"
        onConfirm={() => removeThread(t.id)}
      >
        “{t.title || "Untitled chat"}” and all its messages, tasks and runs will be permanently deleted.
      </ConfirmDialog>
    </>
  );
});

function RowAction({ children, title, onClick, danger }: { children: React.ReactNode; title: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={cn("flex h-5 w-5 items-center justify-center rounded text-faint transition-colors hover:bg-elev", danger ? "hover:text-err" : "hover:text-fg")}
    >
      {children}
    </button>
  );
}

function ProjectSwitcher() {
  const projectId = useApp((s) => s.projectId);
  const project = useProject(projectId);
  const projects = useProjects();
  const recent = useShell((s) => s.recentProjects);
  const setOpenFolder = useShell((s) => s.setOpenFolder);
  const [removing, setRemoving] = useState<Project | null>(null);

  const ordered = useMemo(() => {
    const rank = (id: ID) => {
      const i = recent.indexOf(id);
      return i === -1 ? 1e6 : i;
    };
    return [...projects].sort((a, b) => rank(a.id) - rank(b.id) || b.createdAt - a.createdAt);
  }, [projects, recent]);

  return (
    <>
      <Popover
        className="w-[280px]"
        trigger={({ open, toggle }) => (
          <button
            onClick={toggle}
            className={cn(
              "flex h-9 w-full items-center gap-2 rounded-lg border border-line bg-elev px-2 text-left transition-colors hover:bg-hover",
              open && "bg-hover",
            )}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent/15 text-[11px] font-bold uppercase text-accent">
              {project?.name?.[0] ?? <FolderOpen size={12} />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12.5px] font-medium leading-tight">{project?.name ?? "No project"}</span>
              {project && <span className="block truncate text-[10.5px] leading-tight text-faint">{shortPath(project.rootPath)}</span>}
            </span>
            <ChevronDown size={14} className={cn("shrink-0 text-faint transition-transform", open && "rotate-180")} />
          </button>
        )}
      >
        {(close) => (
          <div className="flex flex-col">
            {ordered.length > 0 && <div className="px-2 pb-1 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-faint">Projects</div>}
            <div className="max-h-[300px] overflow-auto">
              {ordered.map((p) => (
                <div key={p.id} className="group relative">
                  <MenuItem
                    active={p.id === projectId}
                    icon={
                      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-elev text-[10px] font-bold uppercase text-muted">{p.name[0]}</span>
                    }
                    hint={p.id === projectId ? <Check size={13} className="text-accent" /> : undefined}
                    onClick={() => {
                      useApp.getState().setProject(p.id);
                      close();
                    }}
                  >
                    <div className="truncate">{p.name}</div>
                    <div className="truncate text-[10.5px] text-faint">{p.rootPath}</div>
                  </MenuItem>
                  <button
                    title="Remove from HipIDE (files are kept)"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRemoving(p);
                      close();
                    }}
                    className="absolute right-7 top-1/2 hidden -translate-y-1/2 rounded p-1 text-faint hover:bg-elev hover:text-err group-hover:block"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
            {ordered.length > 0 && <div className="my-1 h-px bg-line" />}
            <MenuItem
              icon={<FolderPlus size={14} />}
              onClick={() => {
                close();
                setOpenFolder(true);
              }}
            >
              Open folder…
            </MenuItem>
          </div>
        )}
      </Popover>
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        danger
        title="Remove project?"
        confirmLabel="Remove"
        onConfirm={async () => {
          if (!removing) return;
          try {
            const { rpc } = await import("@/lib/rpc");
            await rpc("projects.remove", { id: removing.id });
            dataStore.set((s) => ({ projects: s.projects.filter((p) => p.id !== removing.id) }));
            if (useApp.getState().projectId === removing.id) useApp.getState().setProject(dataStore.get().projects[0]?.id ?? null);
          } catch (e) {
            toast.error("Could not remove project", { description: e instanceof Error ? e.message : String(e) });
          }
        }}
      >
        “{removing?.name}” will be removed from HipIDE together with its chats. Files on disk are not touched.
      </ConfirmDialog>
    </>
  );
}

const THEME_ORDER: Settings["theme"][] = ["dark", "light", "system"];

function SidebarFooter() {
  const conn = useConnState();
  const settings = useSettings();
  const view = useApp((s) => s.view);
  const theme = settings?.theme ?? "dark";
  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;

  const cycleTheme = () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(theme) + 1) % THEME_ORDER.length]!;
    dataStore.updateSettings({ theme: next }).catch((e) => toast.error("Could not change theme", { description: String(e?.message ?? e) }));
  };

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-t border-line px-2">
      <button
        onClick={() => useApp.getState().openSettings()}
        className={cn(
          "flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium transition-colors",
          view === "settings" ? "bg-hover text-fg" : "text-muted hover:bg-hover hover:text-fg",
        )}
      >
        <SettingsIcon size={14} />
        Settings
      </button>
      <div className="flex-1" />
      <div
        className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[11px] text-faint"
        title={conn === "open" ? "Connected to HipIDE server" : conn === "connecting" ? "Connecting…" : "Disconnected – retrying"}
      >
        {conn === "connecting" ? (
          <Spinner className="h-2.5 w-2.5 border" />
        ) : (
          <span className={cn("h-2 w-2 rounded-full", conn === "open" ? "bg-ok shadow-[0_0_6px] shadow-ok/60" : "bg-err")} />
        )}
        {conn === "open" ? "Online" : conn === "connecting" ? "Connecting" : "Offline"}
      </div>
      <IconButton title={`Theme: ${theme} (click to change)`} onClick={cycleTheme}>
        <ThemeIcon size={14} />
      </IconButton>
    </div>
  );
}
