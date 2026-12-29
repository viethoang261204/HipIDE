/** The chats of this project or of all projects: filter, active only, search, and the user's own groups. */
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Folder, FolderMinus, FolderPlus, Funnel, Layers, Pencil, Plus, Search, Trash2, X, Zap } from "lucide-react";
import type { ChatGroup, ID, Thread } from "@hipide/shared";
import { cn } from "@/components/ui";
import { useApp } from "@/stores/app";
import { dataStore, useApprovals, useDataLoaded, useProjects, useSettings, useThreads } from "@/stores/data";
import { startNewChat } from "@/lib/actions";
import { dayBucket } from "@/lib/format";
import { failed } from "@/features/extensions/store";
import { ContextMenu, type MenuItem as MenuEntry, type MenuState } from "@/features/editor/ContextMenu";
import { Kbd, MOD, MenuItem, Popover } from "./bits";
import { SideSection } from "./SideSection";
import { ThreadRow } from "./Sidebar";
import { useShell } from "./shellStore";

type Filter = "all" | "unread" | "waiting" | "pinned" | "solo" | "team";
const FILTERS: Array<[Filter, string]> = [
  ["all", "All chats"],
  ["unread", "Unread"],
  ["waiting", "Waiting for approval"],
  ["pinned", "Pinned"],
  ["solo", "Solo chats"],
  ["team", "Team chats"],
];
const BUCKETS = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["week", "Previous 7 days"],
  ["earlier", "Earlier"],
] as const;
const DRAG = "application/x-hipide-thread";

const saveGroups = (chatGroups: ChatGroup[]) => void dataStore.updateSettings({ chatGroups }).catch(failed("Không lưu được nhóm"));
const groupsNow = () => dataStore.get().settings?.chatGroups ?? [];

/** a chat is in at most one group; null takes it out */
function moveTo(threadId: ID, groupId: ID | null) {
  saveGroups(
    groupsNow().map((g) => {
      const rest = g.threadIds.filter((x) => x !== threadId);
      return { ...g, threadIds: g.id === groupId ? [...rest, threadId] : rest };
    }),
  );
}
function addGroup(threadId?: ID): ID {
  const id = crypto.randomUUID();
  const rest = groupsNow().map((g) => ({ ...g, threadIds: g.threadIds.filter((x) => x !== threadId) }));
  saveGroups([...rest, { id, name: "New group", threadIds: threadId ? [threadId] : [] }]);
  return id;
}

export function Sessions() {
  const projectId = useApp((s) => s.projectId);
  const openId = useApp((s) => s.threadId);
  const allProjects = useShell((s) => s.allProjects);
  const seen = useShell((s) => s.seen);
  const threads = useThreads(allProjects ? null : projectId);
  const projects = useProjects();
  const approvals = useApprovals();
  const groups = useSettings()?.chatGroups;
  const loaded = useDataLoaded();
  const [query, setQuery] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [activeOnly, setActiveOnly] = useState(false);
  const [naming, setNaming] = useState<ID | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);

  const active = threads.filter((t) => t.status === "running" || t.status === "waiting-approval");
  const shown = useMemo(() => {
    const q = query?.trim().toLowerCase();
    return threads.filter((t) => {
      if (q && !t.title.toLowerCase().includes(q)) return false;
      if (activeOnly && t.status !== "running" && t.status !== "waiting-approval") return false;
      switch (filter) {
        case "unread":
          return t.id !== openId && seen[t.id] != null && t.updatedAt > seen[t.id]!;
        case "waiting":
          return t.status === "waiting-approval" || approvals.some((a) => a.threadId === t.id);
        case "pinned":
          return t.pinned;
        case "solo":
        case "team":
          return t.mode === filter;
        default:
          return true;
      }
    });
  }, [threads, query, activeOnly, filter, seen, openId, approvals]);

  const filtering = !!query?.trim() || activeOnly || filter !== "all";
  const byId = new Map(shown.map((t) => [t.id, t]));
  const grouped = (groups ?? []).map((g) => ({ group: g, threads: g.threadIds.flatMap((id) => byId.get(id) ?? []) }));
  const taken = new Set((groups ?? []).flatMap((g) => g.threadIds));
  const loose = shown.filter((t) => !taken.has(t.id));
  const now = Date.now();

  const rowMenu = (e: React.MouseEvent, t: Thread) => {
    e.preventDefault();
    const all = groupsNow();
    const cur = all.find((g) => g.threadIds.includes(t.id));
    const items: MenuEntry[] = all.filter((g) => g !== cur).map((g) => ({ label: `Move to ${g.name}`, icon: <Folder size={13} />, onClick: () => moveTo(t.id, g.id) }));
    items.push({ label: "Move to new group", icon: <FolderPlus size={13} />, onClick: () => setNaming(addGroup(t.id)) });
    if (cur) items.push({ label: `Remove from ${cur.name}`, icon: <FolderMinus size={13} />, onClick: () => moveTo(t.id, null) });
    setMenu({ x: e.clientX, y: e.clientY, items });
  };
  const row = (t: Thread) => (
    <div
      key={t.id}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG, t.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      onContextMenu={(e) => rowMenu(e, t)}
    >
      <ThreadRow thread={t} project={allProjects ? projects.find((p) => p.id === t.projectId)?.name : undefined} />
    </div>
  );
  const pinned = loose.filter((t) => t.pinned);

  return (
    <SideSection id="sessions" title="Sessions" grow>
      <div className="flex shrink-0 flex-col gap-1 px-2 pb-1">
        <button onClick={startNewChat} title={`New chat (${MOD}+N)`} className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] font-medium hover:bg-hover">
          <Plus size={15} />
          New chat
        </button>
        <div role="group" aria-label="Phạm vi" className="flex rounded-md bg-elev p-0.5">
          <Scope on={!allProjects} onClick={() => useShell.setState({ allProjects: false })} icon={<Folder size={13} />}>
            This project
          </Scope>
          <Scope on={allProjects} onClick={() => useShell.setState({ allProjects: true })} icon={<Layers size={13} />}>
            All projects
          </Scope>
        </div>
        <div className="flex h-7 items-center gap-0.5 text-[12px] text-muted">
          <Popover
            className="w-[190px] min-w-0"
            trigger={({ open, toggle }) => (
              <Tool label={`Filter: ${FILTERS.find((f) => f[0] === filter)![1]}`} on={open || filter !== "all"} onClick={toggle}>
                <Funnel size={13} fill={filter === "all" ? "none" : "currentColor"} />
                <ChevronDown size={11} />
              </Tool>
            )}
          >
            {(close) =>
              FILTERS.map(([id, label]) => (
                <MenuItem
                  key={id}
                  active={filter === id}
                  hint={filter === id ? <Check size={13} className="text-clay" /> : undefined}
                  onClick={() => {
                    setFilter(id);
                    close();
                  }}
                >
                  {label}
                </MenuItem>
              ))
            }
          </Popover>
          <Tool label="Only chats that are running or waiting for you" on={activeOnly} onClick={() => setActiveOnly(!activeOnly)}>
            <Zap size={13} />
            Active · {active.length}
          </Tool>
          <Tool label="Search chats" on={query != null} onClick={() => setQuery(query == null ? "" : null)}>
            <Search size={13} />
          </Tool>
          <span className="flex-1" />
          <Tool label="New group" onClick={() => setNaming(addGroup())}>
            <FolderPlus size={13} />
            <span className="whitespace-nowrap">Group</span>
          </Tool>
        </div>
        {query != null && (
          <div className="relative">
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setQuery(null)}
              aria-label="Search chats"
              placeholder="Search chats…"
              className="h-7 w-full rounded-md border border-line bg-elev px-2 pr-7 text-[12px] text-fg outline-none placeholder:text-faint focus:border-accent-2"
            />
            <button aria-label="Close search" className="absolute right-2 top-1/2 -translate-y-1/2 text-faint hover:text-fg" onClick={() => setQuery(null)}>
              <X size={12} />
            </button>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!loaded ? (
          <div className="flex flex-col gap-1.5 px-1 pt-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-7 animate-pulse rounded-md bg-elev" style={{ opacity: 1 - i * 0.13 }} />
            ))}
          </div>
        ) : (
          <>
            {grouped.map(({ group, threads: list }) =>
              filtering && !list.length ? null : (
                <Group key={group.id} group={group} count={list.length} naming={naming === group.id} onNaming={(on) => setNaming(on ? group.id : null)} openMenu={setMenu}>
                  {list.length ? list.map(row) : <p className="px-2 py-1 text-[12px] text-faint">Drag chats here</p>}
                </Group>
              ),
            )}
            <div
              onDragOver={(e) => e.dataTransfer.types.includes(DRAG) && e.preventDefault()}
              onDrop={(e) => {
                const id = e.dataTransfer.getData(DRAG);
                if (id && taken.has(id)) moveTo(id, null);
              }}
              className="min-h-10"
            >
              {shown.length === 0 && (
                <div className="px-3 py-8 text-center text-xs text-muted">
                  {filtering ? (
                    "No chats match."
                  ) : (
                    <>
                      <div className="mb-1 font-medium text-fg">No chats yet</div>
                      Start one with <Kbd>{MOD}</Kbd> <Kbd>N</Kbd>
                    </>
                  )}
                </div>
              )}
              <Bucket label="Pinned">{pinned.map(row)}</Bucket>
              {BUCKETS.map(([id, label]) => (
                <Bucket key={id} label={label}>
                  {loose.filter((t) => !t.pinned && dayBucket(t.updatedAt, now) === id).map(row)}
                </Bucket>
              ))}
            </div>
          </>
        )}
      </div>
      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
    </SideSection>
  );
}

function Scope({ on, onClick, icon, children }: { on: boolean; onClick: () => void; icon: ReactNode; children: ReactNode }) {
  return (
    <button aria-pressed={on} onClick={onClick} className={cn("flex h-6 min-w-0 flex-1 items-center justify-center gap-1.5 rounded text-[12px]", on ? "bg-bg text-fg" : "text-muted hover:text-fg")}>
      <span className="shrink-0">{icon}</span>
      <span className="truncate">{children}</span>
    </button>
  );
}

function Tool({ label, on, onClick, children }: { label: string; on?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button title={label} aria-label={label} aria-pressed={!!on} onClick={onClick} className={cn("flex h-6 items-center gap-1 whitespace-nowrap rounded px-1.5 hover:bg-hover hover:text-fg", on && "bg-hover text-fg")}>
      {children}
    </button>
  );
}

function Bucket({ label, children }: { label: string; children: ReactNode[] }) {
  if (!children.length) return null;
  return (
    <div className="mb-1">
      <div className="px-2 pb-1 pt-2 text-[11px] text-faint">{label}</div>
      <div className="flex flex-col gap-px">{children}</div>
    </div>
  );
}

function Group({ group, count, naming, onNaming, openMenu, children }: { group: ChatGroup; count: number; naming: boolean; onNaming: (on: boolean) => void; openMenu: (m: MenuState) => void; children: ReactNode }) {
  const folded = useShell((s) => !!s.folded[group.id]);
  const toggle = useShell((s) => s.toggleFold);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (naming) input.current?.select();
  }, [naming]);

  const rename = (name: string) => {
    onNaming(false);
    if (name.trim() && name.trim() !== group.name) saveGroups(groupsNow().map((g) => (g.id === group.id ? { ...g, name: name.trim() } : g)));
  };
  const drag = {
    onDragOver: (e: DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG)) return;
      e.preventDefault();
      setOver(true);
    },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => {
      setOver(false);
      const id = e.dataTransfer.getData(DRAG);
      if (id) moveTo(id, group.id);
    },
  };

  return (
    <div {...drag} className={cn("mb-1 rounded-md", over && "bg-hover/60 outline outline-1 outline-accent-2")}>
      {naming ? (
        <input
          ref={input}
          autoFocus
          aria-label="Group name"
          defaultValue={group.name}
          onBlur={(e) => rename(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") rename(e.currentTarget.value);
            if (e.key === "Escape") onNaming(false);
          }}
          className="my-0.5 h-6 w-full rounded border border-accent-2 bg-elev px-2 text-[12px] text-fg outline-none"
        />
      ) : (
        <button
          aria-expanded={!folded}
          onClick={() => toggle(group.id)}
          onDoubleClick={() => onNaming(true)}
          onContextMenu={(e) => {
            e.preventDefault();
            openMenu({
              x: e.clientX,
              y: e.clientY,
              items: [
                { label: "Rename group", icon: <Pencil size={13} />, onClick: () => onNaming(true) },
                { label: "Delete group (keeps chats)", icon: <Trash2 size={13} />, danger: true, onClick: () => saveGroups(groupsNow().filter((g) => g.id !== group.id)) },
              ],
            });
          }}
          className="flex h-7 w-full items-center gap-1 rounded px-1 text-left text-[12px] text-muted hover:text-fg"
        >
          <ChevronRight size={13} className={cn("shrink-0", !folded && "rotate-90")} />
          <span className="truncate font-medium">{group.name}</span>
          <span className="text-faint">{count}</span>
        </button>
      )}
      {!folded && <div className="flex flex-col gap-px pl-2">{children}</div>}
    </div>
  );
}
