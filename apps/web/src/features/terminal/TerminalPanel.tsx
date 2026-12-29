import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, RotateCw, SplitSquareHorizontal, SquareTerminal, Trash2, Plus, X } from "lucide-react";
import type { ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { Button, Empty, Spinner, cn } from "@/components/ui";
import { ContextMenu, type MenuState } from "@/features/editor/ContextMenu";
import {
  adoptSessions,
  attachSession,
  clearSession,
  closeSession,
  copySelection,
  createSession,
  findInSession,
  fitSession,
  focusSession,
  pasteInto,
  renameSession,
  restartSession,
  useTerminals,
  type TermSession,
} from "./sessions";

function useProjectTerminals(projectId: ID | null) {
  const all = useTerminals((s) => s.sessions);
  const activeId = useTerminals((s) => (projectId ? s.active[projectId] : undefined));
  const sessions = all.filter((s) => s.projectId === projectId);
  return { sessions, active: sessions.find((s) => s.id === activeId) ?? sessions[0] ?? null };
}

/** projects whose terminals were looked up on the server */
const adopted = new Map<ID, Promise<void>>();

export function TerminalPanel({ projectId }: { projectId: ID }) {
  const { sessions, active } = useProjectTerminals(projectId);
  const finding = useTerminals((s) => s.finding);
  const [ready, setReady] = useState(false);
  const list = useRef<HTMLDivElement>(null);

  // take back the terminals that kept running while the page was away, else open a first one
  useEffect(() => {
    let gone = false;
    let p = adopted.get(projectId);
    const first = !p;
    if (!p) adopted.set(projectId, (p = adoptSessions(projectId)));
    void p.then(() => {
      if (gone) return;
      setReady(true);
      if (first && !useTerminals.getState().sessions.some((s) => s.projectId === projectId)) createSession(projectId);
    });
    return () => {
      gone = true;
    };
  }, [projectId]);

  if (!ready && sessions.length === 0)
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  if (!active)
    return (
      <Empty icon={<SquareTerminal className="h-6 w-6" />} title="Không có terminal nào">
        <Button size="sm" variant="secondary" onClick={() => createSession(projectId)} className="mt-2">
          <Plus className="h-3.5 w-3.5" /> Terminal mới
        </Button>
      </Empty>
    );

  const groups = [...new Set(sessions.map((s) => s.group))];
  return (
    <div className="flex h-full min-h-0">
      <div className="relative min-w-0 flex-1">
        {groups.map((g) => (
          <div key={g} className={cn("absolute inset-0 flex", g !== active.group && "pointer-events-none invisible")}>
            {sessions
              .filter((s) => s.group === g)
              .map((s, i) => (
                <TermView key={s.id} s={s} visible={g === active.group} focused={s.id === active.id} border={i > 0} />
              ))}
          </div>
        ))}
        {finding && <FindBox key={active.id} id={active.id} />}
      </div>
      {sessions.length > 1 && (
        <div ref={list} className="w-[160px] shrink-0 overflow-y-auto border-l border-line py-1">
          {groups.flatMap((g) => {
            const mates = sessions.filter((s) => s.group === g);
            return mates.map((s, i) => <TermRow key={s.id} s={s} active={s.id === active.id} branch={mates.length < 2 ? "" : i === mates.length - 1 ? "└" : i === 0 ? "┌" : "├"} />);
          })}
        </div>
      )}
    </div>
  );
}

/** Buttons on the right of the panel header. */
export function TerminalActions({ projectId }: { projectId: ID }) {
  const { active } = useProjectTerminals(projectId);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [shells, setShells] = useState<Array<{ id: string; label: string }>>([]);
  const owner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    rpc("term.shells", {}).then(setShells, () => undefined);
  }, []);
  const pick = () => {
    if (menu) return setMenu(null);
    const b = owner.current!.getBoundingClientRect();
    setMenu({
      x: b.left,
      y: b.bottom + 4,
      items: [
        ...shells.map((s) => ({ label: s.label, icon: <SquareTerminal size={13} />, onClick: () => void createSession(projectId, { shell: s.id }) })),
        "sep" as const,
        { label: "Split terminal", icon: <SplitSquareHorizontal size={13} />, shortcut: "Ctrl+Shift+5", disabled: !active, onClick: () => active && void createSession(projectId, { group: active.group, shell: active.shellId }) },
        { label: "Find", shortcut: "Ctrl+F", disabled: !active, onClick: () => useTerminals.setState({ finding: true }) },
        { label: "Clear", disabled: !active, onClick: () => active && clearSession(active.id) },
      ],
    });
  };
  return (
    <>
      {active && <span className="max-w-[160px] truncate px-1 text-[12px] text-muted">{active.title}</span>}
      <div ref={owner} className="flex items-center">
        <PanelButton title="New terminal (Ctrl+Shift+`)" onClick={() => void createSession(projectId)}>
          <Plus size={15} />
        </PanelButton>
        <button title="Choose a shell" aria-label="Choose a shell" onClick={pick} className="flex h-6 w-4 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg">
          <ChevronDown size={12} />
        </button>
      </div>
      <PanelButton title="Split terminal (Ctrl+Shift+5)" disabled={!active} onClick={() => active && void createSession(projectId, { group: active.group, shell: active.shellId })}>
        <SplitSquareHorizontal size={14} />
      </PanelButton>
      <PanelButton title="Kill terminal" disabled={!active} onClick={() => active && closeSession(active.id)}>
        <Trash2 size={14} />
      </PanelButton>
      <ContextMenu menu={menu} onClose={() => setMenu(null)} owner={owner} />
    </>
  );
}

export function PanelButton({ title, onClick, disabled, children }: { title: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <button title={title} aria-label={title} disabled={disabled} onClick={onClick} className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg disabled:opacity-40">
      {children}
    </button>
  );
}

function FindBox({ id }: { id: string }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState(true);
  const close = () => {
    findInSession(id, "", 1);
    useTerminals.setState({ finding: false });
    focusSession(id);
  };
  const go = (text: string, dir: 1 | -1) => setFound(!text || findInSession(id, text, dir));
  return (
    <div className="absolute right-4 top-1 z-10 flex items-center gap-0.5 rounded-md border border-line bg-panel p-1 shadow-lg">
      <input
        autoFocus
        value={q}
        aria-label="Find in terminal"
        placeholder="Find"
        onChange={(e) => {
          setQ(e.target.value);
          go(e.target.value, -1);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") go(q, e.shiftKey ? 1 : -1);
          if (e.key === "Escape") close();
        }}
        className={cn("h-6 w-[170px] rounded border bg-elev px-1.5 text-[12px] outline-none", found ? "border-line" : "border-err")}
      />
      <PanelButton title="Previous match (Enter)" onClick={() => go(q, -1)}>
        <ChevronUp size={14} />
      </PanelButton>
      <PanelButton title="Next match (Shift+Enter)" onClick={() => go(q, 1)}>
        <ChevronDown size={14} />
      </PanelButton>
      <PanelButton title="Close (Esc)" onClick={close}>
        <X size={14} />
      </PanelButton>
    </div>
  );
}

function TermRow({ s, active, branch }: { s: TermSession; active: boolean; branch: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(s.title);
  const dead = s.status === "exited" || s.status === "error";
  const done = (keep: boolean) => {
    if (keep) renameSession(s.id, draft);
    setEditing(false);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => {
        useTerminals.getState().setActive(s.projectId, s.id);
        requestAnimationFrame(() => focusSession(s.id));
      }}
      onDoubleClick={() => {
        setDraft(s.title);
        setEditing(true);
      }}
      onAuxClick={(e) => e.button === 1 && closeSession(s.id)}
      title={s.status === "exited" ? `Đã thoát (mã ${s.exitCode ?? "?"})` : (s.error ?? `${s.title}\nNhấp đúp để đổi tên`)}
      className={cn("group flex h-[22px] cursor-pointer items-center gap-1.5 pl-2 pr-1 text-[12px]", active ? "bg-hover text-fg" : "text-muted hover:bg-hover/60 hover:text-fg")}
    >
      {branch && <span className="w-2 shrink-0 text-faint">{branch}</span>}
      <SquareTerminal size={13} className={cn("shrink-0", dead && "text-err")} />
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => done(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") done(true);
            else if (e.key === "Escape") done(false);
          }}
          className="min-w-0 flex-1 rounded bg-bg px-1 text-[12px] text-fg outline-none ring-1 ring-accent-2"
        />
      ) : (
        <span className={cn("min-w-0 flex-1 truncate", dead && "line-through opacity-70")}>{s.title}</span>
      )}
      <button
        title="Kill terminal"
        aria-label={`Kill ${s.title}`}
        onClick={(e) => {
          e.stopPropagation();
          closeSession(s.id);
        }}
        className="hidden h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-elev group-hover:flex"
      >
        <Trash2 size={11} />
      </button>
    </div>
  );
}

function TermView({ s, visible, focused, border }: { s: TermSession; visible: boolean; focused: boolean; border: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return attachSession(s.id, el);
  }, [s.id]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !visible) return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => fitSession(s.id));
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [s.id, visible]);
  useEffect(() => {
    if (visible && focused) requestAnimationFrame(() => focusSession(s.id));
  }, [s.id, visible, focused]);

  return (
    <div
      className={cn("relative min-w-0 flex-1 px-2 pt-1", border && "border-l border-line")}
      onFocusCapture={() => useTerminals.getState().setActive(s.projectId, s.id)}
      // like VS Code on Windows: right click copies the selection, or pastes when nothing is selected
      onContextMenu={(e) => {
        e.preventDefault();
        if (!copySelection(s.id)) void pasteInto(s.id);
      }}
    >
      <div ref={ref} className="h-full w-full overflow-hidden" />
      {s.status === "exited" && (
        <div className="absolute bottom-2 right-3 flex items-center gap-2 rounded-lg border border-line bg-panel/95 px-2.5 py-1.5 text-xs text-muted shadow-lg">
          Tiến trình đã thoát{s.exitCode != null ? ` (mã ${s.exitCode})` : ""}
          <Button size="sm" variant="secondary" onClick={() => void restartSession(s.id)}>
            <RotateCw className="h-3 w-3" /> Restart
          </Button>
        </div>
      )}
    </div>
  );
}
