import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Archive, Check, ChevronDown, FolderOpen, FolderPlus, Pencil, Pin, PinOff, Trash2, Users, X } from "lucide-react";
import type { ID, Project, Thread } from "@hipide/shared";
import { cn } from "@/components/ui";
import { useApp } from "@/stores/app";
import { dataStore, useApprovals, useProject, useProjects } from "@/stores/data";
import { openThread, removeThread, updateThread } from "@/lib/actions";
import { shortPath, shortTime } from "@/lib/format";
import { toast } from "sonner";
import { ConfirmDialog, MenuItem, Popover, StatusDot } from "./bits";
import { AccountUsage } from "./AccountUsage";
import { Sessions } from "./Sessions";
import { useShell } from "./shellStore";

export function ChatList() {
  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="shrink-0 px-2 pb-2">
        <ProjectSwitcher />
      </div>
      <AccountUsage />
      <Sessions />
    </div>
  );
}

/** project: shown when the list mixes chats of several projects */
export const ThreadRow = memo(function ThreadRow({ thread: t, project }: { thread: Thread; project?: string }) {
  const active = useApp((s) => s.threadId === t.id && s.view !== "settings");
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
          "focus-visible:ring-1 focus-visible:ring-clay/50",
        )}
      >
        {(t.status !== "idle" || t.mode === "team" || unread) && (
          <span className="flex w-3.5 shrink-0 items-center justify-center">
            {t.status !== "idle" ? <StatusDot status={t.status} /> : t.mode === "team" ? <Users size={12} className="text-faint" /> : <span className="h-1.5 w-1.5 rounded-full bg-accent-2" />}
          </span>
        )}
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
            className="h-6 min-w-0 flex-1 rounded border border-clay bg-elev px-1.5 text-[13px] text-fg outline-none"
          />
        ) : (
          <span className={cn("min-w-0 flex-1 truncate", unread && "font-semibold text-fg")}>
            {t.title || "Untitled chat"}
            {project && <span className="ml-1.5 text-[11px] text-faint">{project}</span>}
          </span>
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
              "flex h-9 w-full items-center gap-2 rounded-lg bg-elev px-2 text-left transition-colors hover:bg-hover",
              open && "bg-hover",
            )}
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-hover text-[11px] font-medium uppercase text-fg">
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
            {ordered.length > 0 && <div className="px-2 pb-1 pt-1.5 text-[10.5px] font-medium text-faint">Projects</div>}
            <div className="max-h-[300px] overflow-auto">
              {ordered.map((p) => (
                <div key={p.id} className="group relative">
                  <MenuItem
                    active={p.id === projectId}
                    icon={
                      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-elev text-[10px] font-bold uppercase text-muted">{p.name[0]}</span>
                    }
                    hint={p.id === projectId ? <Check size={13} className="text-clay" /> : undefined}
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

