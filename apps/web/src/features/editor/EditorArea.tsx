/**
 * Main editor surface: tab strip, breadcrumbs, Monaco code / diff views, image & binary previews,
 * disk-conflict bars, a second editor on the right and Quick Open (Ctrl+P).
 * Consumes useApp().openFileRequest so any feature can open a file (optionally at a line or as a diff).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ChevronRight,
  Copy,
  FileQuestion,
  FileX,
  FolderTree,
  History,
  SplitSquareHorizontal,
  GitCompare,
  Pin,
  RefreshCw,
  Save,
  Search,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
  Code2,
  Columns2,
  Radio,
  Sparkles,
} from "lucide-react";
import type { ID } from "@hipide/shared";
import { onReconnect, useEvent } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore, useProject } from "@/stores/data";
import { Button, cn, Empty, Spinner, toast } from "@/components/ui";
import { useEditor, useProjectTabs, type EditorTab } from "./store";
import {
  disposeBuffer,
  errMsg,
  isDirty,
  keepMine,
  loadBuffer,
  onDiskChanged,
  openBufferPaths,
  reloadFromDisk,
  saveBuffer,
  useBuffersFor,
} from "./buffers";
import { CodeView } from "./CodeView";
import { DiffView } from "./DiffView";
import { QuickOpen } from "./QuickOpen";
import { VersionView } from "./VersionView";
import { SymbolIcon, goToSymbol } from "./OutlineTimeline";
import { symbolsAt, useOutline, useOutlineSync } from "./outline";
import { runFile } from "@/features/terminal/sessions";
import { ConfirmDialog } from "./ConfirmDialog";
import { ContextMenu, copyText, type MenuState } from "./ContextMenu";
import { FileIcon, basename, dirname } from "./fileIcons";
import { GIT_COLOR, GIT_LETTER, scheduleGitRefresh, useGitKind, useGitStatusSync } from "./gitStatus";
import { extEnabled, goLive, useExtEnabled } from "@/features/extensions/store";
import { canFormat, formatNow, formatPath } from "@/features/extensions/format";
import { MarkdownPreview, isMarkdown, usePreview } from "@/features/extensions/MarkdownPreview";

// ───────────────────────── helpers ─────────────────────────

/** Normalise a path from anywhere (chat, tools, search) to a posix project-relative path. */
export function normalizePath(raw: string, rootPath?: string): string {
  let p = raw.replace(/\\/g, "/").trim();
  if (rootPath) {
    const root = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
    const lowerP = p.toLowerCase();
    const lowerR = root.toLowerCase();
    if (lowerP === lowerR) return "";
    if (lowerP.startsWith(lowerR + "/")) p = p.slice(root.length + 1);
  }
  return p.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

export function absolutePath(rootPath: string | undefined, rel: string): string {
  if (!rootPath) return rel;
  const win = rootPath.includes("\\") || /^[a-zA-Z]:/.test(rootPath);
  const sep = win ? "\\" : "/";
  const root = rootPath.replace(/[\\/]+$/, "");
  return rel ? root + sep + (win ? rel.replace(/\//g, "\\") : rel) : root;
}

function formatSize(n?: number) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Module-level so a request is consumed exactly once even if EditorArea remounts. */
let consumedNonce = 0;
let consumedCommand = 0;

// ───────────────────────── entry ─────────────────────────

export function EditorArea() {
  const projectId = useApp((s) => s.projectId);
  if (!projectId) {
    return (
      <div className="h-full bg-bg">
        <Empty icon={<Code2 size={28} />} title="No project open">
          Open a project folder from the sidebar to browse and edit its files.
        </Empty>
      </div>
    );
  }
  return <EditorWorkspace key={projectId} projectId={projectId} />;
}

function EditorWorkspace({ projectId }: { projectId: ID }) {
  const project = useProject(projectId);
  const { tabs, active } = useProjectTabs(projectId);
  const split = useEditor((s) => s.split[projectId] ?? null);
  const command = useEditor((s) => s.command);
  const request = useApp((s) => s.openFileRequest);
  const [pendingClose, setPendingClose] = useState<{ keys: string[]; dirty: string[] } | null>(null);
  const [closing, setClosing] = useState(false);

  useGitStatusSync(projectId);
  useEffect(() => useBuffersFor(projectId), [projectId]);

  const activeTab = tabs.find((t) => t.key === active) ?? null;

  // ── consume open-file requests ──
  useEffect(() => {
    if (!request || request.nonce <= consumedNonce) return;
    consumedNonce = request.nonce;
    const st = useEditor.getState();
    const path = normalizePath(request.path, project?.rootPath);
    if (!path) return;
    const preview = st.previewHint != null && normalizePath(st.previewHint) === path;
    if (st.previewHint) st.setPreviewHint(null);
    st.open(projectId, path, { kind: request.diff ? "diff" : "file", preview, line: request.line });
  }, [request, projectId, project?.rootPath]);

  // ── make sure the active file is loaded ──
  useEffect(() => {
    if (activeTab?.kind === "file") void loadBuffer(projectId, activeTab.path);
  }, [projectId, activeTab?.kind, activeTab?.path]);

  // ── drop buffers no tab references anymore ──
  useEffect(() => {
    const used = new Set(tabs.map((t) => t.path));
    if (split) used.add(split);
    const known = new Set([...openBufferPaths(), ...Object.keys(useEditor.getState().buffers)]);
    for (const p of known) if (!used.has(p)) disposeBuffer(p);
  }, [tabs, split]);

  // ── the right half of a split editor ──
  useEffect(() => {
    if (!split) return;
    void loadBuffer(projectId, split);
    if (tabs.length) return;
    // nothing left on the left: the right half becomes the editor
    useEditor.getState().open(projectId, split);
    useEditor.getState().setSplit(projectId, null);
  }, [projectId, split, tabs.length]);
  const closeSplit = () => {
    const st = useEditor.getState();
    // unsaved text must stay reachable
    if (split && isDirty(split) && !tabs.some((t) => t.path === split)) st.open(projectId, split);
    st.setSplit(projectId, null);
  };

  const ready = useEditor((s) => (activeTab?.kind === "file" ? s.buffers[activeTab.path]?.status === "ready" : false));
  useOutlineSync(activeTab?.kind === "file" ? activeTab.path : null, ready);

  // ── disk sync ──
  useEvent("fs.changed", (d) => {
    if (d.projectId !== projectId) return;
    const changed = d.paths.map((p) => normalizePath(p));
    for (const p of Object.keys(useEditor.getState().buffers)) {
      if (changed.some((c) => c === p || (c && p.startsWith(c + "/")))) void onDiskChanged(projectId, p);
    }
  });
  useEffect(
    () =>
      onReconnect(() => {
        for (const p of Object.keys(useEditor.getState().buffers)) void onDiskChanged(projectId, p);
      }),
    [projectId],
  );

  // ── actions ──
  const save = useCallback(
    async (path: string, auto = false): Promise<boolean> => {
      try {
        const buf = useEditor.getState().buffers[path];
        // a file that does not parse is saved as it is
        if (!auto && buf?.status === "ready" && extEnabled("prettier") && dataStore.get().settings?.formatOnSave && canFormat(path, buf.language)) await formatPath(projectId, path);
        const ok = await saveBuffer(projectId, path);
        if (ok) scheduleGitRefresh(projectId, 300);
        return ok;
      } catch (e) {
        toast.error(`Couldn't save ${basename(path)}`, { description: errMsg(e) });
        return false;
      }
    },
    [projectId],
  );

  // ── auto save: one second after the last edit, never over a newer file on disk ──
  const autoSave = useExtEnabled("auto-save");
  useEffect(() => {
    if (!autoSave) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        for (const [p, b] of Object.entries(useEditor.getState().buffers)) if (b.dirty && !b.saving && !b.diskChanged) void save(p, true);
      }, 1000);
    };
    const pending = () => Object.values(useEditor.getState().buffers).some((b) => b.dirty && !b.diskChanged);
    if (pending()) later();
    const off = useEditor.subscribe((s, prev) => {
      if (s.buffers !== prev.buffers && pending()) later();
    });
    return () => {
      clearTimeout(t);
      off();
    };
  }, [autoSave, save]);

  const saveAll = useCallback(async () => {
    const dirty = Object.entries(useEditor.getState().buffers)
      .filter(([, b]) => b.dirty)
      .map(([p]) => p);
    let n = 0;
    for (const p of dirty) if (await save(p)) n++;
    if (n > 1) toast.success(`Saved ${n} files`);
  }, [save]);

  const requestClose = useCallback(
    (keys: string[]) => {
      if (!keys.length) return;
      const cur = useEditor.getState().projects[projectId]?.tabs ?? [];
      const drop = new Set(keys);
      const stillOpen = new Set(cur.filter((t) => !drop.has(t.key)).map((t) => t.path));
      const half = useEditor.getState().split[projectId];
      if (half) stillOpen.add(half);
      const dirty = [...new Set(cur.filter((t) => drop.has(t.key)).map((t) => t.path))].filter((p) => isDirty(p) && !stillOpen.has(p));
      if (!dirty.length) useEditor.getState().closeMany(projectId, keys);
      else setPendingClose({ keys, dirty });
    },
    [projectId],
  );

  const confirmClose = async (saveFirst: boolean) => {
    if (!pendingClose) return;
    if (saveFirst) {
      setClosing(true);
      for (const p of pendingClose.dirty) {
        if (!(await save(p))) {
          setClosing(false);
          return;
        }
      }
      setClosing(false);
    }
    useEditor.getState().closeMany(projectId, pendingClose.keys);
    setPendingClose(null);
  };

  const cycle = useCallback(
    (dir: 1 | -1) => {
      if (!tabs.length) return;
      const i = tabs.findIndex((t) => t.key === active);
      const next = tabs[(i + dir + tabs.length) % tabs.length];
      useEditor.getState().setActive(projectId, next.key);
    },
    [tabs, active, projectId],
  );

  // ── requests from the menus ──
  useEffect(() => {
    if (!command || command.nonce <= consumedCommand || command.id === "newFile" || command.id === "newFolder") return;
    consumedCommand = command.nonce;
    if (command.id === "saveAll") void saveAll();
    else if (command.id === "closeAll") requestClose(tabs.map((t) => t.key));
    else if (!activeTab) return;
    else if (command.id === "save") void save(activeTab.path);
    else if (command.id === "close") requestClose([activeTab.key]);
    else if (command.id === "split") useEditor.getState().setSplit(projectId, activeTab.path);
    else void (async () => {
      if (isDirty(activeTab.path) && !(await save(activeTab.path))) return;
      if (/\.html?$/i.test(activeTab.path)) void goLive(projectId, activeTab.path);
      else if (!runFile(projectId, activeTab.path)) toast(`HipIDE chưa biết cách chạy ${basename(activeTab.path)}. Mở terminal và chạy bằng lệnh của bạn.`);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command]);

  // ── keyboard ──
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const st = useEditor.getState();
      if (mod && !e.shiftKey && !e.altKey && k === "s") {
        e.preventDefault();
        if (activeTab) void save(activeTab.path);
      } else if (mod && e.altKey && k === "s") {
        e.preventDefault();
        void saveAll();
      } else if (mod && !e.shiftKey && k === "p") {
        e.preventDefault();
        st.setQuickOpen(true);
      } else if (mod && !e.shiftKey && !e.altKey && k === "\\") {
        e.preventDefault();
        if (activeTab) st.setSplit(projectId, activeTab.path);
      } else if ((mod && k === "w") || (e.altKey && k === "w")) {
        if (activeTab) {
          e.preventDefault();
          requestClose([activeTab.key]);
        }
      } else if ((mod || e.altKey) && (e.key === "PageDown" || e.key === "PageUp")) {
        e.preventDefault();
        cycle(e.key === "PageDown" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab, save, saveAll, requestClose, cycle, projectId]);

  return (
    <div className="flex h-full min-h-0 w-full bg-bg">
      <div className="flex min-w-0 flex-1 flex-col">
        {tabs.length > 0 && <TabStrip projectId={projectId} tabs={tabs} active={active} rootPath={project?.rootPath} onClose={requestClose} />}
        {activeTab ? (
          <>
            <Breadcrumbs projectId={projectId} tab={activeTab} projectName={project?.name} onSave={() => void save(activeTab.path)} />
            <TabContent projectId={projectId} tab={activeTab} onSave={() => void save(activeTab.path)} onClose={() => requestClose([activeTab.key])} />
          </>
        ) : (
          <EmptyEditor projectId={projectId} />
        )}
      </div>
      {split && tabs.length > 0 && (
        <div className="flex min-w-0 flex-1 flex-col border-l border-line">
          <div className="flex h-9 shrink-0 items-stretch border-b border-line bg-panel">
            <div title={split} className="relative flex min-w-0 items-center gap-1.5 border-r border-line bg-bg pl-3 pr-1.5 text-[12.5px]">
              <FileIcon name={basename(split)} size={15} />
              <span className="truncate">{basename(split)}</span>
              <SplitDirty path={split} />
              <button title="Close split" aria-label="Close split" onClick={closeSplit} className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-hover">
                <X size={13} />
              </button>
            </div>
          </div>
          <TabContent half projectId={projectId} tab={{ key: `file:${split}`, path: split, kind: "file", preview: false }} onSave={() => void save(split)} onClose={closeSplit} />
        </div>
      )}
      <QuickOpen projectId={projectId} />
      <ConfirmDialog
        open={!!pendingClose}
        title={pendingClose && pendingClose.dirty.length === 1 ? `Save changes to ${basename(pendingClose.dirty[0])}?` : `Save changes to ${pendingClose?.dirty.length ?? 0} files?`}
        body={
          <>
            Your changes will be lost if you don't save them.
            {pendingClose && pendingClose.dirty.length > 1 && (
              <ul className="mt-2 space-y-0.5 font-mono text-[12px] text-fg">
                {pendingClose.dirty.map((p) => (
                  <li key={p} className="truncate">
                    {p}
                  </li>
                ))}
              </ul>
            )}
          </>
        }
        confirmLabel="Save"
        loading={closing}
        onConfirm={() => void confirmClose(true)}
        onClose={() => setPendingClose(null)}
        extra={
          <Button variant="danger" disabled={closing} onClick={() => void confirmClose(false)}>
            Don't save
          </Button>
        }
      />
    </div>
  );
}

function SplitDirty({ path }: { path: string }) {
  return useEditor((s) => s.buffers[path]?.dirty) ? <span title="Chưa lưu" className="h-2 w-2 shrink-0 rounded-full bg-fg/80" /> : null;
}

// ───────────────────────── tabs ─────────────────────────

function TabStrip({
  projectId,
  tabs,
  active,
  rootPath,
  onClose,
}: {
  projectId: ID;
  tabs: EditorTab[];
  active: string | null;
  rootPath?: string;
  onClose: (keys: string[]) => void;
}) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const dragFrom = useRef<number | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const buffers = useEditor((s) => s.buffers);

  // disambiguate identical file names with their parent folder
  const labels = useMemo(() => {
    const count = new Map<string, number>();
    for (const t of tabs) count.set(basename(t.path), (count.get(basename(t.path)) ?? 0) + 1);
    return new Map(tabs.map((t) => [t.key, (count.get(basename(t.path)) ?? 0) > 1 ? basename(dirname(t.path)) || "/" : ""]));
  }, [tabs]);

  useEffect(() => {
    strip.current?.querySelector<HTMLElement>(`[data-tab-active="true"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  const openMenu = (e: React.MouseEvent, tab: EditorTab, idx: number) => {
    e.preventDefault();
    const st = useEditor.getState();
    const others = tabs.filter((t) => t.key !== tab.key).map((t) => t.key);
    const right = tabs.slice(idx + 1).map((t) => t.key);
    const saved = tabs.filter((t) => !buffers[t.path]?.dirty).map((t) => t.key);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Close", icon: <X size={13} />, shortcut: "Alt+W", onClick: () => onClose([tab.key]) },
        { label: "Close others", disabled: !others.length, onClick: () => onClose(others) },
        { label: "Close to the right", disabled: !right.length, onClick: () => onClose(right) },
        { label: "Close saved", disabled: !saved.length, onClick: () => onClose(saved) },
        { label: "Close all", icon: <XCircle size={13} />, onClick: () => onClose(tabs.map((t) => t.key)) },
        "sep",
        ...(tab.preview ? [{ label: "Keep open", icon: <Pin size={13} />, onClick: () => st.pin(projectId, tab.key) }] : []),
        tab.kind === "file"
          ? { label: "Open changes", icon: <GitCompare size={13} />, onClick: () => st.open(projectId, tab.path, { kind: "diff" }) }
          : { label: "Open file", icon: <Code2 size={13} />, onClick: () => st.open(projectId, tab.path, { kind: "file" }) },
        {
          label: "Reveal in explorer",
          icon: <FolderTree size={13} />,
          onClick: () => {
            useApp.getState().openSide("files");
            st.revealInExplorer(tab.path);
          },
        },
        { label: "Split right", icon: <SplitSquareHorizontal size={13} />, shortcut: "Ctrl+\\", onClick: () => st.setSplit(projectId, tab.path) },
        "sep",
        { label: "Copy path", icon: <Copy size={13} />, onClick: () => void copyText(absolutePath(rootPath, tab.path)) },
        { label: "Copy relative path", onClick: () => void copyText(tab.path) },
      ],
    });
  };

  return (
    <div
      ref={strip}
      className="flex h-9 shrink-0 items-stretch overflow-x-auto overflow-y-hidden border-b border-line bg-panel [scrollbar-width:none]"
      onWheel={(e) => {
        if (strip.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) strip.current.scrollLeft += e.deltaY;
      }}
      onDoubleClick={(e) => {
        // double-click on empty strip space → quick open
        if (e.target === e.currentTarget) useEditor.getState().setQuickOpen(true);
      }}
    >
      {tabs.map((t, i) => (
        <Tab
          key={t.key}
          tab={t}
          active={t.key === active}
          hint={labels.get(t.key) ?? ""}
          dirty={!!buffers[t.path]?.dirty}
          saving={!!buffers[t.path]?.saving}
          dropTarget={dragOver === i}
          onSelect={() => useEditor.getState().setActive(projectId, t.key)}
          onPin={() => useEditor.getState().pin(projectId, t.key)}
          onClose={() => onClose([t.key])}
          onContextMenu={(e) => openMenu(e, t, i)}
          onDragStart={(e) => {
            dragFrom.current = i;
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", t.path);
          }}
          onDragOver={(e) => {
            if (dragFrom.current == null) return;
            e.preventDefault();
            setDragOver(i);
          }}
          onDragEnd={() => {
            dragFrom.current = null;
            setDragOver(null);
          }}
          onDrop={(e) => {
            e.preventDefault();
            if (dragFrom.current != null && dragFrom.current !== i) useEditor.getState().moveTab(projectId, dragFrom.current, i);
            dragFrom.current = null;
            setDragOver(null);
          }}
        />
      ))}
      <div className="min-w-4 flex-1" onDoubleClick={() => useEditor.getState().setQuickOpen(true)} />
      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

function Tab({
  tab,
  active,
  hint,
  dirty,
  saving,
  dropTarget,
  onSelect,
  onPin,
  onClose,
  onContextMenu,
  onDragStart,
  onDragOver,
  onDragEnd,
  onDrop,
}: {
  tab: EditorTab;
  active: boolean;
  hint: string;
  dirty: boolean;
  saving: boolean;
  dropTarget: boolean;
  onSelect: () => void;
  onPin: () => void;
  onClose: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDrop: (e: React.DragEvent) => void;
}) {
  const git = useGitKind(tab.path);
  const name = basename(tab.path);
  return (
    <div
      role="tab"
      aria-selected={active}
      data-tab-active={active}
      draggable
      title={tab.version ? `${tab.path} · ${tab.version.label}` : tab.kind === "diff" ? `${tab.path} (changes vs HEAD)` : tab.path}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault(); // no autoscroll
        if (e.button === 0) onSelect();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose();
        }
      }}
      onDoubleClick={onPin}
      onContextMenu={onContextMenu}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDrop={onDrop}
      className={cn(
        "group relative flex max-w-[240px] shrink-0 cursor-pointer select-none items-center gap-1.5 border-r border-line pl-3 pr-1.5 text-[12.5px] transition-colors",
        active ? "bg-bg text-fg" : "text-muted hover:bg-hover/60 hover:text-fg",
        dropTarget && "bg-accent/10",
      )}
    >
      {active && <span className="absolute inset-x-0 top-0 h-[2px] bg-accent" />}
      {tab.kind === "diff" ? <GitCompare size={13} className="shrink-0 text-accent-2" /> : tab.version ? <History size={13} className="shrink-0 text-accent-2" /> : <FileIcon name={name} size={15} />}
      <span className={cn("truncate", tab.preview && "italic", git && GIT_COLOR[git])}>{name}</span>
      {tab.kind === "diff" && <span className="shrink-0 text-[11px] text-faint">diff</span>}
      {tab.version && <span className="truncate text-[11px] text-faint">{tab.version.label}</span>}
      {hint && <span className="shrink-0 truncate text-[11px] text-faint">{hint}</span>}
      <span className="relative ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
        {saving ? (
          <Spinner className="h-3 w-3 text-faint" />
        ) : (
          <>
            {dirty && <span className="absolute h-2 w-2 rounded-full bg-fg/80 group-hover:hidden" />}
            <button
              title="Close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              className={cn(
                "flex h-5 w-5 items-center justify-center rounded hover:bg-hover",
                dirty ? "hidden group-hover:flex" : active ? "flex" : "invisible group-hover:visible",
              )}
            >
              <X size={13} />
            </button>
          </>
        )}
      </span>
    </div>
  );
}

// ───────────────────────── breadcrumbs ─────────────────────────

function Breadcrumbs({ projectId, tab, projectName, onSave }: { projectId: ID; tab: EditorTab; projectName?: string; onSave: () => void }) {
  const git = useGitKind(tab.path);
  const buf = useEditor((s) => s.buffers[tab.path]);
  const live = useExtEnabled("live-server") && /\.html?$/i.test(tab.path);
  const format = useExtEnabled("prettier") && buf?.status === "ready" && canFormat(tab.path, buf.language);
  const markdown = useExtEnabled("markdown-preview") && isMarkdown(tab.path);
  const preview = usePreview((s) => s.on);
  const tool = "flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg";
  const outline = useOutline();
  const line = useEditor((s) => s.cursor?.line ?? 0);
  const symbols = tab.kind === "file" && outline.path === tab.path ? symbolsAt(outline.symbols, line) : [];
  const parts = tab.path.split("/");
  const reveal = (i: number) => {
    useApp.getState().openSide("files");
    useEditor.getState().revealInExplorer(parts.slice(0, i + 1).join("/"));
  };
  return (
    <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-line/60 bg-bg px-3 text-[12px] text-muted">
      <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
        {projectName && (
          <>
            <span className="shrink-0 text-faint">{projectName}</span>
            <ChevronRight size={12} className="shrink-0 text-faint" />
          </>
        )}
        {parts.map((seg, i) => {
          const last = i === parts.length - 1;
          return (
            <span key={i} className={cn("flex items-center gap-0.5", last ? "shrink-0" : "min-w-0")}>
              <button
                onClick={() => reveal(i)}
                className={cn("flex items-center gap-1 truncate rounded px-1 hover:bg-hover hover:text-fg", last && "text-fg")}
                title="Reveal in explorer"
              >
                {last && <FileIcon name={seg} size={14} />}
                <span className="truncate">{seg}</span>
              </button>
              {!last && <ChevronRight size={12} className="shrink-0 text-faint" />}
            </span>
          );
        })}
        {symbols.map((s, i) => (
          <span key={i} className="flex min-w-0 items-center gap-0.5">
            <ChevronRight size={12} className="shrink-0 text-faint" />
            <button onClick={() => goToSymbol(projectId, tab.path, s)} title={s.name} className="flex min-w-0 items-center gap-1 rounded px-1 hover:bg-hover hover:text-fg">
              <SymbolIcon kind={s.kind} size={12} />
              <span className="truncate">{s.name}</span>
            </button>
          </span>
        ))}
        {tab.kind === "diff" && <span className="ml-1.5 shrink-0 rounded bg-accent-2/15 px-1.5 text-[10.5px] text-accent-2">HEAD ↔ working tree</span>}
        {git && tab.kind === "file" && (
          <span className={cn("ml-1.5 shrink-0 font-mono text-[10.5px] font-semibold", GIT_COLOR[git])} title={git}>
            {GIT_LETTER[git]}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {tab.kind === "file" && live && (
          <button onClick={() => void goLive(projectId, tab.path)} className={tool} title="Open with Live Server">
            <Radio size={12} /> Live
          </button>
        )}
        {tab.kind === "file" && markdown && (
          <button aria-pressed={preview} onClick={() => usePreview.setState({ on: !preview })} className={cn(tool, preview && "bg-hover text-fg")} title="Markdown Preview">
            <Columns2 size={12} /> Preview
          </button>
        )}
        {tab.kind === "file" && format && (
          <button onClick={() => void formatNow(projectId, tab.path)} className={tool} title="Format with Prettier (Shift+Alt+F)">
            <Sparkles size={12} /> Format
          </button>
        )}
        {tab.kind === "file" && git && (
          <button
            onClick={() => useEditor.getState().open(projectId, tab.path, { kind: "diff" })}
            className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
            title="Open changes vs HEAD"
          >
            <GitCompare size={12} /> Changes
          </button>
        )}
        {tab.kind === "file" && (
          <button onClick={() => useEditor.getState().setSplit(projectId, tab.path)} className={tool} title="Split right (Ctrl+\)" aria-label="Split right">
            <SplitSquareHorizontal size={13} />
          </button>
        )}
        {buf?.dirty && (
          <button onClick={onSave} className="flex items-center gap-1 rounded px-1.5 py-0.5 text-clay hover:bg-hover" title="Save (Ctrl+S)">
            <Save size={12} /> Save
          </button>
        )}
      </div>
    </div>
  );
}

// ───────────────────────── content ─────────────────────────

function Bar({ tone, icon, children, actions }: { tone: "warn" | "err"; icon: ReactNode; children: ReactNode; actions: ReactNode }) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[12px]",
        tone === "warn" ? "border-warn/30 bg-warn/10 text-warn" : "border-err/30 bg-err/10 text-err",
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-fg/90">{children}</span>
      <div className="flex shrink-0 items-center gap-1">{actions}</div>
    </div>
  );
}

function TabContent({ projectId, tab, onSave, onClose, half }: { projectId: ID; tab: EditorTab; onSave: () => void; onClose: () => void; half?: boolean }) {
  const previewing = usePreview((s) => s.on);
  const markdown = useExtEnabled("markdown-preview") && previewing && !half && isMarkdown(tab.path);
  const buf = useEditor((s) => s.buffers[tab.path]);

  if (tab.version) {
    return (
      <div className="min-h-0 flex-1">
        <VersionView key={tab.key} projectId={projectId} path={tab.path} id={tab.version.id} label={tab.version.label} />
      </div>
    );
  }
  if (tab.kind === "diff") {
    return (
      <div className="min-h-0 flex-1">
        <DiffView key={tab.path} projectId={projectId} path={tab.path} onSave={onSave} />
      </div>
    );
  }

  let body: ReactNode;
  if (!buf || buf.status === "loading") {
    body = (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  } else if (buf.status === "error") {
    body = (
      <Empty icon={<FileX size={28} />} title={`Couldn't open ${basename(tab.path)}`}>
        <div className="mb-3 break-words text-err">{buf.error}</div>
        <Button size="sm" onClick={() => void loadBuffer(projectId, tab.path, true)}>
          <RefreshCw size={12} /> Retry
        </Button>
      </Empty>
    );
  } else if (buf.status === "image") {
    body = <ImagePreview src={buf.imageSrc!} name={basename(tab.path)} size={buf.size} />;
  } else if (buf.status === "binary") {
    body = (
      <Empty icon={<FileQuestion size={28} />} title="Binary file">
        {basename(tab.path)} ({formatSize(buf.size)}) is not displayed because it is binary or uses an unsupported encoding.
      </Empty>
    );
  } else {
    body = (
      <div className="flex h-full min-w-0">
        <div className="min-w-0 flex-1">
          <CodeView half={half} projectId={projectId} path={tab.path} onSave={onSave} />
        </div>
        {markdown && (
          <div className="min-w-0 flex-1">
            <MarkdownPreview path={tab.path} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {buf?.diskChanged === "modified" && (
        <Bar
          tone="warn"
          icon={<AlertTriangle size={13} className="shrink-0" />}
          actions={
            <>
              <Button size="sm" variant="ghost" onClick={() => void reloadFromDisk(projectId, tab.path)}>
                <RefreshCw size={12} /> Reload from disk
              </Button>
              <Button size="sm" variant="ghost" onClick={() => keepMine(tab.path)}>
                Keep my version
              </Button>
            </>
          }
        >
          This file changed on disk while you have unsaved edits.
        </Bar>
      )}
      {buf?.diskChanged === "deleted" && (
        <Bar
          tone="err"
          icon={<FileX size={13} className="shrink-0" />}
          actions={
            <>
              <Button size="sm" variant="ghost" onClick={onSave}>
                <Save size={12} /> Save to restore
              </Button>
              <Button size="sm" variant="ghost" onClick={onClose}>
                Close tab
              </Button>
            </>
          }
        >
          This file was deleted on disk.
        </Bar>
      )}
      <div className="min-h-0 flex-1">{body}</div>
    </div>
  );
}

function ImagePreview({ src, name, size }: { src: string; name: string; size?: number }) {
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [fit, setFit] = useState(true);
  return (
    <div className="flex h-full flex-col">
      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
        style={{
          backgroundColor: "var(--color-bg)",
          backgroundImage:
            "linear-gradient(45deg, var(--color-elev) 25%, transparent 25%), linear-gradient(-45deg, var(--color-elev) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--color-elev) 75%), linear-gradient(-45deg, transparent 75%, var(--color-elev) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
        }}
      >
        <img
          src={src}
          alt={name}
          onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          onClick={() => setFit((v) => !v)}
          className={cn("shadow-lg [image-rendering:auto]", fit ? "max-h-full max-w-full cursor-zoom-in object-contain" : "max-w-none cursor-zoom-out")}
        />
      </div>
      <div className="flex h-7 shrink-0 items-center gap-3 border-t border-line bg-panel px-3 text-[11px] text-muted">
        {dims && (
          <span>
            {dims.w} × {dims.h}
          </span>
        )}
        <span>{formatSize(size)}</span>
        <button className="ml-auto flex items-center gap-1 hover:text-fg" onClick={() => setFit((v) => !v)}>
          {fit ? <ZoomIn size={12} /> : <ZoomOut size={12} />}
          {fit ? "Actual size" : "Fit"}
        </button>
      </div>
    </div>
  );
}

// ───────────────────────── empty state ─────────────────────────

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded bg-elev px-1.5 py-0.5 font-mono text-[10.5px] text-muted">{children}</kbd>;
}

function EmptyEditor({ projectId }: { projectId: ID }) {
  const recent = useEditor((s) => s.recent[projectId]) ?? [];
  const st = useEditor.getState;
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-8">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <div>
            <div className="text-sm font-semibold text-fg">Editor</div>
            <div className="text-xs text-muted">Open a file from the explorer, or jump straight to one.</div>
          </div>
        </div>
        <div className="space-y-1 text-[12.5px]">
          {[
            { label: "Go to file", keys: ["Ctrl", "P"], run: () => st().setQuickOpen(true), icon: <Search size={13} /> },
            { label: "Find in files", keys: ["Ctrl", "Shift", "F"], run: () => st().focusSearch(), icon: <Search size={13} /> },
            { label: "Show explorer", keys: [], run: () => useApp.getState().openSide("files"), icon: <FolderTree size={13} /> },
          ].map((a) => (
            <button key={a.label} onClick={a.run} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-muted hover:bg-hover hover:text-fg">
              <span className="text-faint">{a.icon}</span>
              <span className="flex-1">{a.label}</span>
              <span className="flex gap-1">
                {a.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </button>
          ))}
        </div>
        {recent.length > 0 && (
          <>
            <div className="mb-1 mt-6 px-2 text-[10.5px] font-medium text-faint">Recent</div>
            <div className="space-y-px">
              {recent.slice(0, 8).map((p) => (
                <button
                  key={p}
                  onClick={() => st().open(projectId, p, { kind: "file" })}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-[12.5px] hover:bg-hover"
                >
                  <FileIcon name={basename(p)} size={13} />
                  <span className="text-fg">{basename(p)}</span>
                  <span className="truncate text-[11px] text-faint">{dirname(p)}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
