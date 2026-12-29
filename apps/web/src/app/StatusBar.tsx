import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Bell, BellOff, CircleX, GitBranch, LoaderCircle, Monitor, Moon, Radio, Sun, TriangleAlert, WifiOff } from "lucide-react";
import type { ID, Settings } from "@hipide/shared";
import { cn, toast } from "@/components/ui";
import { onEvent, rpc, useConnState } from "@/lib/rpc";
import { formatCost, formatTokens } from "@/lib/format";
import { openThread } from "@/lib/actions";
import { useApp } from "@/stores/app";
import { dataStore, useApprovals, useRuns, useSettings } from "@/stores/data";
import { useEditor, useProjectTabs } from "@/features/editor/store";
import { useProblems } from "@/features/editor/problems";
import { activeCodeEditor } from "@/features/editor/CodeView";
import { languageLabel } from "@/features/editor/monaco";
import { goLive, stopLive, useExtEnabled, useLiveServer } from "@/features/extensions/store";
import { useGitStatusStore, useGitStatusSync } from "@/features/editor/gitStatus";

const THEMES: Settings["theme"][] = ["dark", "light", "system"];

/** tokens of today, refreshed when a run ends */
function useToday() {
  const [today, setToday] = useState<{ tokens: number; cost: number } | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      rpc("usage.summary", { days: 1 })
        .then(({ rows }) => setToday({ tokens: rows.reduce((n, r) => n + r.inputTokens + r.outputTokens, 0), cost: rows.reduce((n, r) => n + (r.costUsd ?? 0), 0) }))
        .catch(() => undefined);
    void load();
    const off = onEvent("run.updated", (r) => {
      if (!r.endedAt) return;
      clearTimeout(timer);
      timer = setTimeout(load, 800);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
  return today;
}

export function StatusBar() {
  const projectId = useApp((s) => s.projectId);
  useGitStatusSync(projectId);
  const branch = useGitStatusStore((s) => s.branch);
  const changes = useGitStatusStore((s) => Object.keys(s.files).length);
  const ahead = useGitStatusStore((s) => s.ahead);
  const behind = useGitStatusStore((s) => s.behind);
  const errors = useProblems((s) => s.list.filter((p) => p.error).length);
  const warnings = useProblems((s) => s.list.length) - errors;
  const conn = useConnState();
  const settings = useSettings();
  const approvals = useApprovals();
  const running = useRuns().filter((r) => r.status === "running" || r.status === "queued").length;
  const today = useToday();
  const view = useApp((s) => s.view);
  const theme = settings?.theme ?? "dark";
  const ThemeIcon = theme === "dark" ? Moon : theme === "light" ? Sun : Monitor;
  const notify = settings?.notifications !== false;
  const save = (patch: Partial<Settings>) => dataStore.updateSettings(patch).catch((e) => toast.error("Không lưu được cài đặt", { description: String(e?.message ?? e) }));

  return (
    <footer className="flex h-[22px] shrink-0 items-center border-t border-line bg-panel px-1 text-[11.5px] text-muted">
      {conn !== "open" && (
        <Cell tone="err" title="Mất kết nối tới server HipIDE, đang thử lại">
          <WifiOff size={12} /> Mất kết nối
        </Cell>
      )}
      {branch && (
        <Cell title="Source control" onClick={() => useApp.getState().openSide("git")}>
          <GitBranch size={12} /> {branch}
          {changes > 0 && "*"}
          {ahead > 0 && (
            <span className="flex items-center">
              {ahead}
              <ArrowUp size={11} />
            </span>
          )}
          {behind > 0 && (
            <span className="flex items-center">
              {behind}
              <ArrowDown size={11} />
            </span>
          )}
        </Cell>
      )}
      <Cell title="Problems (Ctrl+Shift+M)" onClick={() => useApp.getState().openPanel("problems", true)}>
        <CircleX size={12} /> {errors} <TriangleAlert size={12} /> {warnings}
      </Cell>
      {running > 0 && (
        <Cell title="Agent đang chạy" onClick={() => useApp.getState().openSide("agents")}>
          <LoaderCircle size={12} className="animate-spin text-clay" /> {running} đang chạy
        </Cell>
      )}
      {approvals.length > 0 && (
        <Cell tone="warn" title="Mở chat đang chờ duyệt" onClick={() => openThread(approvals[0]!.threadId)}>
          <TriangleAlert size={12} /> {approvals.length} chờ duyệt
        </Cell>
      )}
      <div className="flex-1" />
      {projectId && view === "editor" && <EditorCells projectId={projectId} />}
      {projectId && <LiveCell projectId={projectId} />}
      {today && today.tokens > 0 && (
        <Cell title="Bảng usage" onClick={() => useApp.getState().openSettings("usage")}>
          Hôm nay {formatTokens(today.tokens)} token{today.cost > 0 && ` · ${formatCost(today.cost)}`}
        </Cell>
      )}
      <Cell title={`Giao diện: ${theme}`} onClick={() => save({ theme: THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]! })}>
        <ThemeIcon size={12} />
      </Cell>
      <Cell title={notify ? "Thông báo đang bật" : "Thông báo đang tắt"} onClick={() => save({ notifications: !notify })}>
        {notify ? <Bell size={12} /> : <BellOff size={12} />}
      </Cell>
    </footer>
  );
}

/** cursor, indentation, line ends and language of the file being edited */
function EditorCells({ projectId }: { projectId: ID }) {
  const { tabs, active } = useProjectTabs(projectId);
  const tab = tabs.find((t) => t.key === active);
  const cursor = useEditor((s) => s.cursor);
  const buf = useEditor((s) => (tab ? s.buffers[tab.path] : undefined));
  if (!tab || tab.kind !== "file" || buf?.status !== "ready") return null;
  return (
    <>
      {cursor && (
        <>
          <Cell
            title="Go to line (Ctrl+G)"
            onClick={() => {
              activeCodeEditor?.focus();
              activeCodeEditor?.trigger("status", "editor.action.gotoLine", null);
            }}
          >
            Ln {cursor.line}, Col {cursor.col}
            {cursor.selected > 0 && ` (${cursor.selected} selected)`}
          </Cell>
          <Cell title="Indentation">{cursor.insertSpaces ? `Spaces: ${cursor.tabSize}` : `Tab Size: ${cursor.tabSize}`}</Cell>
          <Cell title="Encoding">UTF-8</Cell>
          <Cell title="End of line">{cursor.eol}</Cell>
        </>
      )}
      <Cell title="Language">{languageLabel(buf.language)}</Cell>
    </>
  );
}

/** "Go Live" like VS Code's Live Server: opens the HTML file being edited, else the project folder */
function LiveCell({ projectId }: { projectId: ID }) {
  const on = useExtEnabled("live-server");
  const live = useLiveServer(projectId);
  if (!on) return null;
  if (live)
    return (
      <Cell title={`Live Server đang chạy ở ${live.url}. Bấm để tắt`} onClick={() => void stopLive(projectId)}>
        <Radio size={12} className="text-ok" /> Port {live.port}
      </Cell>
    );
  const go = () => {
    const tabs = useEditor.getState().projects[projectId];
    const path = tabs?.tabs.find((t) => t.key === tabs.active)?.path;
    void goLive(projectId, path && /\.html?$/i.test(path) ? path : undefined);
  };
  return (
    <Cell title="Mở project trong trình duyệt bằng Live Server" onClick={go}>
      <Radio size={12} /> Go Live
    </Cell>
  );
}

function Cell({ children, title, onClick, tone }: { children: ReactNode; title: string; onClick?: () => void; tone?: "warn" | "err" }) {
  return (
    <button
      title={title}
      aria-label={title}
      onClick={onClick}
      disabled={!onClick}
      className={cn("flex h-full items-center gap-1 whitespace-nowrap px-1.5", onClick && "hover:bg-hover hover:text-fg", tone === "warn" && "text-warn", tone === "err" && "text-err")}
    >
      {children}
    </button>
  );
}
