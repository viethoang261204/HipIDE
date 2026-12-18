import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Eraser, Plus, RotateCw, SquareTerminal, Trash2, X } from "lucide-react";
import { useApp } from "@/stores/app";
import { Button, Empty, cn } from "@/components/ui";
import {
  attachSession,
  clearSession,
  closeSession,
  createSession,
  fitSession,
  focusSession,
  renameSession,
  restartSession,
  useTerminals,
  wireTerminalEvents,
  type TermSession,
} from "./sessions";

wireTerminalEvents();

export function TerminalPanel() {
  const projectId = useApp((s) => s.projectId);
  const allSessions = useTerminals((s) => s.sessions);
  const activeMap = useTerminals((s) => s.active);
  const sessions = allSessions.filter((s) => s.projectId === projectId);
  const activeId = projectId ? (activeMap[projectId] ?? sessions[0]?.id ?? null) : null;
  const active = sessions.find((s) => s.id === activeId) ?? null;
  const autoCreated = useRef(new Set<string>());

  // open a first terminal automatically for a project
  useEffect(() => {
    if (!projectId) return;
    if (sessions.length === 0 && !autoCreated.current.has(projectId)) {
      autoCreated.current.add(projectId);
      void createSession(projectId);
    }
  }, [projectId, sessions.length]);

  useEffect(() => {
    if (!projectId) return;
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && (e.code === "Backquote" || e.key === "~")) {
        e.preventDefault();
        void createSession(projectId);
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [projectId]);

  if (!projectId) {
    return (
      <div className="h-full bg-bg">
        <Empty icon={<SquareTerminal className="h-6 w-6" />} title="Chưa chọn project">
          Chọn hoặc tạo một project để mở terminal.
        </Empty>
      </div>
    );
  }

  const newTerm = () => void createSession(projectId);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line bg-panel pl-1 pr-1">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {sessions.map((s) => (
            <TermTab
              key={s.id}
              s={s}
              active={s.id === activeId}
              onSelect={() => {
                useTerminals.getState().setActive(projectId, s.id);
                requestAnimationFrame(() => focusSession(s.id));
              }}
            />
          ))}
          <button
            title="Terminal mới (Ctrl+Shift+`)"
            onClick={newTerm}
            className="ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
        {active && (
          <div className="flex shrink-0 items-center gap-0.5">
            {active.status !== "running" && active.status !== "starting" && (
              <Button size="sm" variant="ghost" onClick={() => void restartSession(active.id)} title="Khởi động lại">
                <RotateCw className="h-3.5 w-3.5" /> Restart
              </Button>
            )}
            <Button size="icon" variant="ghost" title="Xoá màn hình" onClick={() => clearSession(active.id)}>
              <Eraser className="h-3.5 w-3.5" />
            </Button>
            <Button size="icon" variant="ghost" title="Đóng terminal (kill)" onClick={() => closeSession(active.id)}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        {sessions.length === 0 ? (
          <Empty icon={<SquareTerminal className="h-6 w-6" />} title="Không có terminal nào">
            <Button size="sm" variant="secondary" onClick={newTerm} className="mt-2">
              <Plus className="h-3.5 w-3.5" /> Terminal mới
            </Button>
          </Empty>
        ) : (
          sessions.map((s) => <TermView key={s.id} s={s} visible={s.id === activeId} />)
        )}
      </div>
    </div>
  );
}

function TermTab({ s, active, onSelect }: { s: TermSession; active: boolean; onSelect: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(s.title);
  const dot =
    s.status === "running" ? "bg-ok" : s.status === "starting" ? "bg-warn animate-pulse" : s.status === "error" ? "bg-err" : "bg-faint";
  return (
    <div
      onClick={onSelect}
      onDoubleClick={() => {
        setDraft(s.title);
        setEditing(true);
      }}
      onAuxClick={(e) => e.button === 1 && closeSession(s.id)}
      title={s.status === "exited" ? `Đã thoát (mã ${s.exitCode ?? "?"})` : s.error ?? "Nhấp đúp để đổi tên"}
      className={cn(
        "group flex h-6 max-w-[180px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md pl-2 pr-1 text-xs",
        active ? "bg-elev text-fg" : "text-muted hover:bg-hover hover:text-fg",
      )}
    >
      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
      {editing ? (
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onBlur={() => {
            renameSession(s.id, draft);
            setEditing(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              renameSession(s.id, draft);
              setEditing(false);
            } else if (e.key === "Escape") setEditing(false);
          }}
          className="w-24 rounded bg-bg px-1 text-xs text-fg outline-none ring-1 ring-accent"
        />
      ) : (
        <span className={cn("truncate", s.status === "exited" && "line-through opacity-70")}>{s.title}</span>
      )}
      <button
        title="Đóng"
        onClick={(e) => {
          e.stopPropagation();
          closeSession(s.id);
        }}
        className={cn("flex h-4 w-4 shrink-0 items-center justify-center rounded hover:bg-hover", active ? "opacity-100" : "opacity-0 group-hover:opacity-100")}
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

function TermView({ s, visible }: { s: TermSession; visible: boolean }) {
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
    requestAnimationFrame(() => {
      fitSession(s.id);
      focusSession(s.id);
    });
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [s.id, visible]);

  return (
    <div className={cn("absolute inset-0 px-2 pt-1", visible ? "visible" : "invisible pointer-events-none")}>
      <div ref={ref} className="h-full w-full overflow-hidden" />
      {s.status === "exited" && visible && (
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

export default TerminalPanel;
