/** The panel under the editor: Problems, Terminal and Ports. */
import { useMemo, type ReactNode } from "react";
import { ChevronDown, ChevronUp, CircleX, ExternalLink, Radio, SquareTerminal, TriangleAlert, X } from "lucide-react";
import type { ID } from "@hipide/shared";
import { useApp, type PanelTab } from "@/stores/app";
import { Button, Empty, cn } from "@/components/ui";
import { useProblems, type Problem } from "@/features/editor/problems";
import { useEditor } from "@/features/editor/store";
import { FileIcon, basename, dirname } from "@/features/editor/fileIcons";
import { goLive, stopLive, useExtEnabled, useLiveServer } from "@/features/extensions/store";
import { PanelButton, TerminalActions, TerminalPanel } from "./TerminalPanel";

export function BottomPanel() {
  const projectId = useApp((s) => s.projectId);
  const tab = useApp((s) => s.panelTab);
  const max = useApp((s) => s.panelMax);
  const problems = useProblems((s) => s.list.length);
  const live = useLiveServer(projectId);
  const tabs: Array<[PanelTab, string, number]> = [
    ["problems", "Problems", problems],
    ["terminal", "Terminal", 0],
    ["ports", "Ports", live ? 1 : 0],
  ];
  const app = useApp.getState;
  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex h-[34px] shrink-0 items-center gap-1 pl-2 pr-1.5">
        <div role="tablist" aria-label="Panel" className="flex h-full min-w-0 flex-1">
          {tabs.map(([id, label, n]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => app().openPanel(id)}
              className={cn("relative flex items-center gap-1.5 px-2.5 text-[12px]", tab === id ? "text-fg" : "text-muted hover:text-fg")}
            >
              {label}
              {n > 0 && <span className="rounded-full bg-elev px-1.5 text-[10.5px] leading-4 text-muted">{n}</span>}
              {tab === id && <span className="absolute inset-x-2.5 bottom-1 h-px bg-clay" />}
            </button>
          ))}
        </div>
        {tab === "terminal" && projectId && <TerminalActions projectId={projectId} />}
        <PanelButton title={max ? "Restore panel size" : "Maximize panel"} onClick={() => app().setPanelMax(!max)}>
          {max ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
        </PanelButton>
        <PanelButton title="Close panel (Ctrl+J)" onClick={() => app().toggleBottomPanel(false)}>
          <X size={15} />
        </PanelButton>
      </div>
      <div className="min-h-0 flex-1">
        {!projectId ? (
          <Empty icon={<SquareTerminal size={22} />} title="Chưa mở project">
            Mở một thư mục để dùng terminal.
          </Empty>
        ) : tab === "problems" ? (
          <Problems projectId={projectId} />
        ) : tab === "ports" ? (
          <Ports projectId={projectId} />
        ) : (
          <TerminalPanel key={projectId} projectId={projectId} />
        )}
      </div>
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => <div className="px-4 py-2 text-[12.5px] text-muted">{children}</div>;

function Problems({ projectId }: { projectId: ID }) {
  const list = useProblems((s) => s.list);
  const files = useMemo(() => {
    const m = new Map<string, Problem[]>();
    for (const p of list) m.set(p.path, [...(m.get(p.path) ?? []), p]);
    return [...m];
  }, [list]);
  if (!list.length) return <Note>Không có lỗi nào trong các file đang mở.</Note>;
  return (
    <div className="h-full overflow-auto pb-2 text-[12.5px]">
      {files.map(([path, items]) => (
        <div key={path}>
          <div className="flex h-[22px] items-center gap-1.5 px-3" title={path}>
            <FileIcon name={basename(path)} size={15} />
            <span>{basename(path)}</span>
            <span className="truncate text-[11.5px] text-faint">{dirname(path)}</span>
            <span className="rounded-full bg-elev px-1.5 text-[10.5px] text-muted">{items.length}</span>
          </div>
          {items.map((p, i) => (
            <button
              key={i}
              onClick={() => {
                useApp.getState().setView("editor");
                useEditor.getState().open(projectId, path, { line: p.line, col: p.col });
              }}
              className="flex min-h-[22px] w-full items-center gap-1.5 pl-8 pr-3 text-left hover:bg-hover"
            >
              {p.error ? <CircleX size={13} className="shrink-0 text-err" /> : <TriangleAlert size={13} className="shrink-0 text-warn" />}
              <span className="min-w-0 truncate">{p.message}</span>
              {p.source && <span className="shrink-0 text-faint">{p.source}</span>}
              <span className="shrink-0 text-faint">
                [Ln {p.line}, Col {p.col}]
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function Ports({ projectId }: { projectId: ID }) {
  const on = useExtEnabled("live-server");
  const live = useLiveServer(projectId);
  if (!on) return <Note>Live Server đang tắt trong Extensions.</Note>;
  if (!live)
    return (
      <div className="flex items-center gap-3 px-4 py-2 text-[12.5px] text-muted">
        Chưa có cổng nào mở từ HipIDE.
        <Button size="sm" variant="secondary" onClick={() => void goLive(projectId)}>
          <Radio size={12} /> Go Live
        </Button>
      </div>
    );
  return (
    <div className="flex items-center gap-3 px-4 py-2 text-[12.5px]">
      <Radio size={13} className="text-ok" />
      <span className="tabular-nums">{live.port}</span>
      <span className="text-muted">Live Server</span>
      <button onClick={() => window.open(live.url, "_blank", "noopener")} className="flex items-center gap-1 text-accent-2 hover:underline">
        {live.url} <ExternalLink size={12} />
      </button>
      <Button size="sm" variant="ghost" onClick={() => void stopLive(projectId)}>
        Stop
      </Button>
    </div>
  );
}
