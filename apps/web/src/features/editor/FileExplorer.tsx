/**
 * Project file explorer: lazy tree (fs.tree depth 1 per folder), file icons, git colouring,
 * live refresh on fs.changed / git.changed, inline create / rename, delete with confirmation,
 * context menu, keyboard navigation, filter (fs.findFiles), collapse all, refresh.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Scissors,
  SplitSquareHorizontal,
  SquareTerminal,
  FilePlus,
  FolderPlus,
  GitCompare,
  ListCollapse,
  Pencil,
  Radio,
  RefreshCw,
  Search,
  Trash2,
  X,
  FolderOpen,
} from "lucide-react";
import type { FileNode, ID } from "@hipide/shared";
import { onReconnect, rpc, useEvent } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useProject } from "@/stores/data";
import { Button, cn, Empty, Spinner, toast } from "@/components/ui";
import { useEditor } from "./store";
import { disposeBuffer, errMsg, isDirty, renameBuffers } from "./buffers";
import { ContextMenu, copyText, type MenuItem, type MenuState } from "./ContextMenu";
import { ConfirmDialog } from "./ConfirmDialog";
import { FileIcon, FolderIcon, basename, dirname } from "./fileIcons";
import { GIT_COLOR, GIT_LETTER, scheduleGitRefresh, useGitKind, useGitStatusSync } from "./gitStatus";
import { absolutePath, normalizePath } from "./EditorArea";
import { extEnabled, goLive } from "@/features/extensions/store";
import { createSession } from "@/features/terminal/sessions";
import { SideSection } from "@/app/SideSection";
import { useShell } from "@/app/shellStore";
import { OutlineSection, TimelineSection } from "./OutlineTimeline";

const ROOT = "";
const INDENT = 12;
/** file or folder waiting for Paste */
let clip: { projectId: ID; path: string; cut: boolean } | null = null;
const DRAG = "application/x-hipide-path";
let consumedCommand = 0;
const isUnder = (p: string, dir: string) => dir === ROOT || p === dir || p.startsWith(dir + "/");
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

type Editing = { mode: "rename"; path: string; type: "file" | "dir" } | { mode: "new"; parent: string; type: "file" | "dir" };

type Row = { kind: "node"; node: FileNode; depth: number } | { kind: "new"; parent: string; type: "file" | "dir"; depth: number };

function expandedKey(projectId: ID) {
  return `hipide-explorer-expanded:${projectId}`;
}
function loadExpanded(projectId: ID): Set<string> {
  try {
    const raw = localStorage.getItem(expandedKey(projectId));
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function validateName(name: string): string | null {
  const n = name.trim();
  if (!n) return "A name is required";
  if (/[<>:"|?*\x00-\x1f]/.test(n)) return "Name contains invalid characters";
  if (n.split(/[\\/]/).some((s) => s === ".." || s === ".")) return "Name can't contain . or .. segments";
  return null;
}

/** Build a virtual directory map from a flat list of file paths (filter mode). */
function treeFromPaths(paths: string[]): Record<string, FileNode[]> {
  const map: Record<string, Map<string, FileNode>> = { [ROOT]: new Map() };
  for (const p of paths) {
    const parts = p.split("/");
    let dir = ROOT;
    for (let i = 0; i < parts.length; i++) {
      const path = join(dir, parts[i]);
      const type = i === parts.length - 1 ? "file" : "dir";
      (map[dir] ??= new Map()).set(path, { path, name: parts[i], type });
      if (type === "dir") map[path] ??= new Map();
      dir = path;
    }
  }
  const out: Record<string, FileNode[]> = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = [...v.values()].sort((a, b) => (a.type !== b.type ? (a.type === "dir" ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true })));
  }
  return out;
}

// ───────────────────────── entry ─────────────────────────

export function FileExplorer() {
  const projectId = useApp((s) => s.projectId);
  if (!projectId) {
    return (
      <Empty icon={<FolderOpen size={24} />} title="No project open">
        Open a project to browse its files.
      </Empty>
    );
  }
  return <Explorer key={projectId} projectId={projectId} />;
}

function Explorer({ projectId }: { projectId: ID }) {
  const project = useProject(projectId);
  const [dirs, setDirs] = useState<Record<string, FileNode[]>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [rootError, setRootError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded(projectId));
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [toDelete, setToDelete] = useState<FileNode | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [filterResults, setFilterResults] = useState<string[] | null>(null);
  const [filterLoading, setFilterLoading] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const inflight = useRef(new Map<string, Promise<void>>());

  const activePath = useEditor((s) => {
    const p = s.projects[projectId];
    return p?.tabs.find((t) => t.key === p.active)?.path ?? null;
  });
  const command = useEditor((s) => s.command);
  const [dropDir, setDropDir] = useState<string | null>(null);
  const treeFolded = useShell((s) => !!s.folded["files"]);
  const outlineFolded = useShell((s) => s.folded["outline"] ?? true);
  const explorerReveal = useEditor((s) => s.explorerReveal);

  useGitStatusSync(projectId);

  useEffect(() => {
    try {
      localStorage.setItem(expandedKey(projectId), JSON.stringify([...expanded]));
    } catch {
      /* quota */
    }
  }, [expanded, projectId]);

  // ── loading ──
  const loadDir = useCallback(
    (dir: string): Promise<void> => {
      const running = inflight.current.get(dir);
      if (running) return running;
      setLoading((s) => new Set(s).add(dir));
      const p = (async () => {
        try {
          const nodes = await rpc("fs.tree", { projectId, path: dir || undefined, depth: 1 });
          setDirs((d) => {
            const next = { ...d, [dir]: nodes };
            // prune cached sub-folders that disappeared
            const alive = new Set(nodes.filter((n) => n.type === "dir").map((n) => n.path));
            for (const k of Object.keys(next)) {
              if (k !== dir && dirname(k) === dir && !alive.has(k)) {
                for (const kk of Object.keys(next)) if (isUnder(kk, k)) delete next[kk];
              }
            }
            return next;
          });
          if (dir === ROOT) setRootError(null);
        } catch (e) {
          if (dir === ROOT) setRootError(errMsg(e));
          else {
            setDirs((d) => {
              const next = { ...d };
              delete next[dir];
              return next;
            });
            setExpanded((s) => {
              if (!s.has(dir)) return s;
              const n = new Set(s);
              n.delete(dir);
              return n;
            });
          }
        } finally {
          inflight.current.delete(dir);
          setLoading((s) => {
            const n = new Set(s);
            n.delete(dir);
            return n;
          });
        }
      })();
      inflight.current.set(dir, p);
      return p;
    },
    [projectId],
  );

  const refreshAll = useCallback(async () => {
    const loaded = Object.keys(dirsRef.current);
    await Promise.all((loaded.length ? loaded : [ROOT]).map((d) => loadDir(d)));
    scheduleGitRefresh(projectId, 0);
  }, [loadDir, projectId]);

  useEffect(() => {
    void loadDir(ROOT);
  }, [loadDir]);

  // load children of expanded, visible folders
  useEffect(() => {
    if (filterResults) return;
    const visible = (p: string): boolean => {
      const parent = dirname(p);
      return parent === ROOT ? !!dirs[ROOT] : expanded.has(parent) && visible(parent);
    };
    for (const d of expanded) {
      if (!(d in dirs) && !inflight.current.has(d) && visible(d) && dirs[dirname(d)]?.some((n) => n.path === d)) void loadDir(d);
    }
  }, [expanded, dirs, loadDir, filterResults]);

  // ── live refresh ──
  const pending = useRef<Set<string>>(new Set());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEvent("fs.changed", (d) => {
    if (d.projectId !== projectId) return;
    for (const p of d.paths) pending.current.add(normalizePath(p));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const changed = [...pending.current];
      pending.current.clear();
      const loaded = dirsRef.current;
      const reload = new Set<string>();
      if (changed.length > 200) Object.keys(loaded).forEach((k) => reload.add(k));
      else
        for (const p of changed) {
          const parent = dirname(p);
          if (parent in loaded) reload.add(parent);
          if (p in loaded) reload.add(p);
        }
      reload.forEach((dir) => void loadDir(dir));
    }, 150);
  });
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  useEffect(() => onReconnect(() => void refreshAll()), [refreshAll]);

  // ── filter (server-side fuzzy file search, rendered as a tree) ──
  useEffect(() => {
    const q = filter.trim();
    if (!q) {
      setFilterResults(null);
      setFilterLoading(false);
      return;
    }
    let cancelled = false;
    setFilterLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await rpc("fs.findFiles", { projectId, query: q, limit: 200 });
        if (!cancelled) setFilterResults(r);
      } catch {
        if (!cancelled) setFilterResults([]);
      } finally {
        if (!cancelled) setFilterLoading(false);
      }
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [filter, projectId]);

  const filterTree = useMemo(() => (filterResults ? treeFromPaths(filterResults) : null), [filterResults]);
  const viewDirs = filterTree ?? dirs;
  const isExpanded = useCallback((p: string) => (filterTree ? true : expanded.has(p)), [filterTree, expanded]);

  // ── rows ──
  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (dir: string, depth: number) => {
      if (editing?.mode === "new" && editing.parent === dir) out.push({ kind: "new", parent: dir, type: editing.type, depth });
      for (const node of viewDirs[dir] ?? []) {
        out.push({ kind: "node", node, depth });
        if (node.type === "dir" && isExpanded(node.path)) walk(node.path, depth + 1);
      }
    };
    walk(ROOT, 0);
    return out;
  }, [viewDirs, isExpanded, editing]);

  const nodeRows = useMemo(() => rows.filter((r): r is Extract<Row, { kind: "node" }> => r.kind === "node"), [rows]);

  useEffect(() => {
    if (!selected) return;
    listRef.current?.querySelector(`[data-path="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected, rows]);

  // ── reveal request (from tabs / breadcrumbs) ──
  useEffect(() => {
    if (!explorerReveal) return;
    const target = normalizePath(explorerReveal.path);
    setFilter("");
    setFilterOpen(false);
    (async () => {
      const parts = target.split("/");
      const ancestors = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
      setExpanded((s) => {
        const n = new Set(s);
        ancestors.forEach((a) => n.add(a));
        return n;
      });
      for (const a of ancestors) if (!(a in dirsRef.current)) await loadDir(a);
      setSelected(target);
      listRef.current?.focus();
    })();
  }, [explorerReveal, loadDir]);

  // ── actions ──
  const toggle = (path: string, open?: boolean) =>
    setExpanded((s) => {
      const n = new Set(s);
      const want = open ?? !n.has(path);
      if (want) n.add(path);
      else n.delete(path);
      return n;
    });

  const openFile = (path: string, pin: boolean) => {
    if (!pin) useEditor.getState().setPreviewHint(path);
    useApp.getState().openFile(path);
  };

  const startNew = (type: "file" | "dir", base?: FileNode | null) => {
    const parent = base ? (base.type === "dir" ? base.path : dirname(base.path)) : ROOT;
    if (parent) toggle(parent, true);
    setFilter("");
    setEditing({ mode: "new", parent, type });
  };

  const commitNew = async (parent: string, type: "file" | "dir", name: string) => {
    const err = validateName(name);
    if (err) return toast.error(err);
    const path = join(parent, name.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""));
    try {
      await rpc("fs.create", { projectId, path, type });
      setEditing(null);
      await loadDir(parent);
      const sub = dirname(path);
      if (sub !== parent) {
        // nested "a/b/c.ts" – expand created folders
        setExpanded((s) => {
          const n = new Set(s);
          const parts = path.split("/");
          for (let i = 1; i < parts.length; i++) n.add(parts.slice(0, i).join("/"));
          return n;
        });
      }
      setSelected(path);
      if (type === "file") openFile(path, true);
      else toggle(path, true);
      scheduleGitRefresh(projectId);
    } catch (e) {
      toast.error(`Couldn't create ${type === "dir" ? "folder" : "file"}`, { description: errMsg(e) });
    }
  };

  const commitRename = async (node: { path: string }, name: string) => {
    const err = validateName(name);
    if (err) return toast.error(err);
    setEditing(null);
    await movePath(node.path, join(dirname(node.path), name.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")));
  };

  const moveInto = async (from: string, dir: string) => {
    const to = join(dir, basename(from));
    if (to === from || isUnder(dir || "/", from)) return;
    if (await movePath(from, to)) toast(`Đã chuyển ${basename(from)} vào ${dir || project?.name || "thư mục gốc"}`, { action: { label: "Hoàn tác", onClick: () => void movePath(to, from) } });
  };

  const copyInto = async (from: string, dir: string) => {
    try {
      const { path } = await rpc("fs.copy", { projectId, from, to: join(dir, basename(from)) });
      if (dir) toggle(dir, true);
      await loadDir(dir);
      setSelected(path);
      scheduleGitRefresh(projectId);
    } catch (e) {
      toast.error("Copy failed", { description: errMsg(e) });
    }
  };
  const paste = (node: FileNode | null) => {
    if (!clip || clip.projectId !== projectId) return;
    const dir = node ? (node.type === "dir" ? node.path : dirname(node.path)) : ROOT;
    if (!clip.cut) return void copyInto(clip.path, dir);
    void moveInto(clip.path, dir);
    clip = null;
  };

  const movePath = async (from: string, to: string): Promise<boolean> => {
    if (to === from) return false;
    try {
      await rpc("fs.rename", { projectId, from, to });
      renameBuffers(projectId, from, to);
      useEditor.getState().renamePath(projectId, from, to);
      setExpanded((s) => new Set([...s].map((p) => (isUnder(p, from) ? to + p.slice(from.length) : p))));
      setDirs((d) => {
        const next: Record<string, FileNode[]> = {};
        for (const [k, v] of Object.entries(d)) if (!(k !== ROOT && isUnder(k, from))) next[k] = v;
        return next;
      });
      await loadDir(dirname(from));
      if (dirname(to) !== dirname(from) && dirname(to) in dirsRef.current) await loadDir(dirname(to));
      setSelected(to);
      scheduleGitRefresh(projectId);
      return true;
    } catch (e) {
      toast.error("Rename failed", { description: errMsg(e) });
      return false;
    }
  };

  const doDelete = async () => {
    if (!toDelete) return;
    const path = toDelete.path;
    setDeleting(true);
    try {
      await rpc("fs.delete", { projectId, path });
      const st = useEditor.getState();
      const tabs = st.projects[projectId]?.tabs ?? [];
      const keys = tabs.filter((t) => isUnder(t.path, path)).map((t) => t.key);
      if (keys.length) st.closeMany(projectId, keys);
      for (const p of Object.keys(st.buffers)) if (isUnder(p, path)) disposeBuffer(p);
      st.removePath(projectId, path);
      setExpanded((s) => new Set([...s].filter((p) => !isUnder(p, path))));
      await loadDir(dirname(path));
      if (selected && isUnder(selected, path)) setSelected(dirname(path) || null);
      scheduleGitRefresh(projectId);
      setToDelete(null);
    } catch (e) {
      toast.error("Delete failed", { description: errMsg(e) });
    } finally {
      setDeleting(false);
    }
  };

  const collapseAll = () => setExpanded(new Set());

  // "New file" from the menu bar
  useEffect(() => {
    if (!command || command.nonce <= consumedCommand || (command.id !== "newFile" && command.id !== "newFolder")) return;
    consumedCommand = command.nonce;
    useShell.getState().setFold("files", false);
    startNew(command.id === "newFile" ? "file" : "dir", selectedNode(nodeRows, selected));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [command]);

  const openTerminal = (path: string) => {
    useApp.getState().openPanel("terminal");
    createSession(projectId, { cwd: path });
  };
  const openBeside = (path: string) => {
    useApp.getState().setView("editor");
    const tabs = useEditor.getState().projects[projectId]?.tabs.length;
    if (tabs) useEditor.getState().setSplit(projectId, path);
    else openFile(path, true);
  };
  const revealOnDisk = (path: string) => void rpc("fs.reveal", { projectId, path }).catch((e) => toast.error("Không mở được", { description: errMsg(e) }));

  const nodeMenu = (node: FileNode | null, x: number, y: number) => {
    const items: MenuItem[] = [
      { label: "New file…", icon: <FilePlus size={13} />, onClick: () => startNew("file", node) },
      { label: "New folder…", icon: <FolderPlus size={13} />, onClick: () => startNew("dir", node) },
    ];
    if (node) {
      items.push(
        "sep",
        ...(node.type === "file"
          ? ([
              { label: "Open", onClick: () => openFile(node.path, true) },
              { label: "Open to the side", icon: <SplitSquareHorizontal size={13} />, onClick: () => openBeside(node.path) },
              ...(/\.html?$/i.test(node.path) && extEnabled("live-server") ? [{ label: "Open with Live Server", icon: <Radio size={13} />, onClick: () => void goLive(projectId, node.path) }] : []),
              { label: "Open changes", icon: <GitCompare size={13} />, onClick: () => useApp.getState().openFile(node.path, { diff: true }) },
              "sep",
            ] as MenuItem[])
          : [{ label: "Find in folder…", icon: <Search size={13} />, onClick: () => useEditor.getState().focusSearch(`${node.path}/**`) }]),
        { label: "Open in terminal", icon: <SquareTerminal size={13} />, onClick: () => openTerminal(node.path) },
        { label: "Reveal in File Explorer", icon: <FolderOpen size={13} />, onClick: () => revealOnDisk(node.path) },
        "sep",
        { label: "Cut", icon: <Scissors size={13} />, shortcut: "Ctrl+X", onClick: () => (clip = { projectId, path: node.path, cut: true }) },
        { label: "Copy", icon: <Copy size={13} />, shortcut: "Ctrl+C", onClick: () => (clip = { projectId, path: node.path, cut: false }) },
        { label: "Paste", icon: <ClipboardPaste size={13} />, shortcut: "Ctrl+V", disabled: clip?.projectId !== projectId, onClick: () => paste(node) },
        { label: "Duplicate", icon: <CopyPlus size={13} />, onClick: () => void copyInto(node.path, dirname(node.path)) },
        "sep",
        { label: "Rename…", icon: <Pencil size={13} />, shortcut: "F2", onClick: () => setEditing({ mode: "rename", path: node.path, type: node.type }) },
        { label: "Delete", icon: <Trash2 size={13} />, shortcut: "Del", danger: true, onClick: () => setToDelete(node) },
        "sep",
        { label: "Copy path", icon: <Copy size={13} />, onClick: () => void copyText(absolutePath(project?.rootPath, node.path)) },
        { label: "Copy relative path", onClick: () => void copyText(node.path) },
      );
    } else {
      items.push(
        "sep",
        { label: "Paste", icon: <ClipboardPaste size={13} />, shortcut: "Ctrl+V", disabled: clip?.projectId !== projectId, onClick: () => paste(null) },
        { label: "Open in terminal", icon: <SquareTerminal size={13} />, onClick: () => openTerminal("") },
        { label: "Reveal in File Explorer", icon: <FolderOpen size={13} />, onClick: () => revealOnDisk("") },
        "sep",
        { label: "Refresh", icon: <RefreshCw size={13} />, onClick: () => void refreshAll() },
        { label: "Collapse all", icon: <ListCollapse size={13} />, onClick: collapseAll },
        { label: "Copy project path", icon: <Copy size={13} />, onClick: () => void copyText(project?.rootPath ?? "") },
      );
    }
    setMenu({ x, y, items });
  };

  // ── keyboard ──
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (editing || (e.target as HTMLElement).tagName === "INPUT") return;
    const idx = nodeRows.findIndex((r) => r.node.path === selected);
    const cur = idx >= 0 ? nodeRows[idx] : null;
    const go = (i: number) => {
      const r = nodeRows[Math.max(0, Math.min(nodeRows.length - 1, i))];
      if (r) setSelected(r.node.path);
    };
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        go(idx + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        go(idx < 0 ? nodeRows.length - 1 : idx - 1);
        break;
      case "Home":
        e.preventDefault();
        go(0);
        break;
      case "End":
        e.preventDefault();
        go(nodeRows.length - 1);
        break;
      case "ArrowRight":
        if (!cur) break;
        e.preventDefault();
        if (cur.node.type === "dir") {
          if (!isExpanded(cur.node.path)) toggle(cur.node.path, true);
          else go(idx + 1);
        }
        break;
      case "ArrowLeft":
        if (!cur) break;
        e.preventDefault();
        if (cur.node.type === "dir" && isExpanded(cur.node.path) && !filterTree) toggle(cur.node.path, false);
        else if (dirname(cur.node.path)) setSelected(dirname(cur.node.path));
        break;
      case "Enter":
        if (!cur) break;
        e.preventDefault();
        if (cur.node.type === "dir") toggle(cur.node.path);
        else openFile(cur.node.path, true);
        break;
      case " ":
        if (!cur) break;
        e.preventDefault();
        if (cur.node.type === "dir") toggle(cur.node.path);
        else openFile(cur.node.path, false);
        break;
      case "F2":
        if (!cur) break;
        e.preventDefault();
        setEditing({ mode: "rename", path: cur.node.path, type: cur.node.type });
        break;
      case "Delete":
        if (!cur) break;
        e.preventDefault();
        setToDelete(cur.node);
        break;
      default:
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          setFilterOpen(true);
          setTimeout(() => filterRef.current?.focus(), 0);
        } else if (e.ctrlKey || e.metaKey) {
          const k = e.key.toLowerCase();
          if ((k === "c" || k === "x") && cur) clip = { projectId, path: cur.node.path, cut: k === "x" };
          else if (k === "v") paste(cur?.node ?? null);
          else break;
          e.preventDefault();
        }
    }
  };

  /** handlers that let a row (or the empty space, dir = "") take a dragged file */
  const dropOn = (dir: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes(DRAG)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = e.ctrlKey ? "copy" : "move";
      setDropDir(dir);
    },
    onDrop: (e: React.DragEvent) => {
      const from = e.dataTransfer.getData(DRAG);
      setDropDir(null);
      if (!from) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.ctrlKey) void copyInto(from, dir);
      else void moveInto(from, dir);
    },
  });

  const deleteDirtyCount = toDelete ? Object.keys(useEditor.getState().buffers).filter((p) => isUnder(p, toDelete.path) && isDirty(p)).length : 0;
  const rootLoaded = ROOT in dirs;

  return (
    <div className="flex h-full min-h-0 flex-col bg-panel text-[12.5px]">
      <SideSection id="files" title={project?.name ?? "Explorer"} grow extra={<div className="flex items-center gap-0.5">
        <IconBtn title="New file" onClick={() => startNew("file", selectedNode(nodeRows, selected))}>
          <FilePlus size={14} />
        </IconBtn>
        <IconBtn title="New folder" onClick={() => startNew("dir", selectedNode(nodeRows, selected))}>
          <FolderPlus size={14} />
        </IconBtn>
        <IconBtn
          title="Filter files (Ctrl+F)"
          active={filterOpen}
          onClick={() => {
            setFilterOpen((v) => !v);
            if (filterOpen) setFilter("");
            else setTimeout(() => filterRef.current?.focus(), 0);
          }}
        >
          <Search size={14} />
        </IconBtn>
        <IconBtn title="Refresh" onClick={() => void refreshAll()}>
          <RefreshCw size={14} className={cn(loading.size > 0 && "animate-spin")} />
        </IconBtn>
        <IconBtn title="Collapse all" onClick={collapseAll}>
          <ListCollapse size={14} />
        </IconBtn>
      </div>}>

      {filterOpen && (
        <div className="shrink-0 border-b border-line p-1.5">
          <div className="flex items-center rounded-md bg-elev focus-within:border-clay">
            <Search size={12} className="ml-2 shrink-0 text-faint" />
            <input
              ref={filterRef}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setFilter("");
                  setFilterOpen(false);
                  listRef.current?.focus();
                } else if (e.key === "ArrowDown" || e.key === "Enter") {
                  e.preventDefault();
                  const first = nodeRows.find((r) => r.node.type === "file");
                  if (first) {
                    setSelected(first.node.path);
                    if (e.key === "Enter") openFile(first.node.path, true);
                    else listRef.current?.focus();
                  }
                }
              }}
              placeholder="Filter files by name"
              spellCheck={false}
              className="h-6 min-w-0 flex-1 bg-transparent px-2 text-[12px] text-fg outline-none placeholder:text-faint"
            />
            {filterLoading ? (
              <Spinner className="mr-2 h-3 w-3 text-faint" />
            ) : (
              filter && (
                <button className="mr-1 rounded p-0.5 text-faint hover:text-fg" onClick={() => setFilter("")}>
                  <X size={12} />
                </button>
              )
            )}
          </div>
        </div>
      )}

      <div
        ref={listRef}
        tabIndex={0}
        role="tree"
        onKeyDown={onKeyDown}
        onContextMenu={(e) => {
          if (e.defaultPrevented) return;
          e.preventDefault();
          nodeMenu(null, e.clientX, e.clientY);
        }}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) setSelected(null);
        }}
        {...dropOn(ROOT)}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropDir(null)}
        onDragEnd={() => setDropDir(null)}
        className={cn("min-h-0 flex-1 overflow-auto py-1 outline-none", dropDir === ROOT && "bg-accent-2/10")}
      >
        {rootError ? (
          <Empty icon={<FolderOpen size={22} />} title="Couldn't read the project folder">
            <div className="mb-3 break-words text-err">{rootError}</div>
            <Button size="sm" onClick={() => void loadDir(ROOT)}>
              <RefreshCw size={12} /> Retry
            </Button>
          </Empty>
        ) : !rootLoaded ? (
          <div className="flex justify-center py-6 text-muted">
            <Spinner />
          </div>
        ) : filterTree && filterResults && filterResults.length === 0 && !filterLoading ? (
          <div className="px-4 py-6 text-center text-xs text-muted">No files match “{filter}”</div>
        ) : rows.length === 0 ? (
          <Empty title="This folder is empty">
            <Button size="sm" className="mt-2" onClick={() => startNew("file", null)}>
              <FilePlus size={12} /> New file
            </Button>
          </Empty>
        ) : (
          rows.map((r) =>
            r.kind === "new" ? (
              <InlineInput
                key={`new:${r.parent}`}
                depth={r.depth}
                type={r.type}
                name=""
                initial=""
                onSubmit={(name) => void commitNew(r.parent, r.type, name)}
                onCancel={() => setEditing(null)}
              />
            ) : editing?.mode === "rename" && editing.path === r.node.path ? (
              <InlineInput
                key={`rename:${r.node.path}`}
                depth={r.depth}
                type={r.node.type}
                name={r.node.name}
                initial={r.node.name}
                onSubmit={(name) => void commitRename(r.node, name)}
                onCancel={() => setEditing(null)}
              />
            ) : (
              <TreeRow
                key={r.node.path}
                node={r.node}
                depth={r.depth}
                expanded={r.node.type === "dir" && isExpanded(r.node.path)}
                loading={loading.has(r.node.path)}
                selected={selected === r.node.path}
                active={activePath === r.node.path}
                highlight={filterTree ? filter.trim() : ""}
                drop={dropOn(r.node.type === "dir" ? r.node.path : dirname(r.node.path))}
                dropping={dropDir !== null && dropDir !== ROOT && isUnder(r.node.path, dropDir)}
                onClick={() => {
                  setSelected(r.node.path);
                  if (r.node.type === "dir") {
                    if (!filterTree) toggle(r.node.path);
                  } else openFile(r.node.path, false);
                }}
                onDoubleClick={() => r.node.type === "file" && openFile(r.node.path, true)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setSelected(r.node.path);
                  nodeMenu(r.node, e.clientX, e.clientY);
                }}
              />
            ),
          )
        )}
      </div>
      </SideSection>
      <OutlineSection projectId={projectId} grow={treeFolded} />
      <TimelineSection projectId={projectId} grow={treeFolded && outlineFolded} />

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />
      <ConfirmDialog
        open={!!toDelete}
        title={`Delete ${toDelete?.type === "dir" ? "folder" : "file"}?`}
        body={
          <>
            Permanently delete <span className="font-mono text-fg">{toDelete?.path}</span>
            {toDelete?.type === "dir" ? " and everything inside it" : ""}?
            {deleteDirtyCount > 0 && (
              <div className="mt-2 text-warn">
                {deleteDirtyCount} open file{deleteDirtyCount > 1 ? "s have" : " has"} unsaved changes that will be lost.
              </div>
            )}
          </>
        }
        confirmLabel="Delete"
        danger
        loading={deleting}
        onConfirm={() => void doDelete()}
        onClose={() => setToDelete(null)}
      />
    </div>
  );
}

function selectedNode(rows: Extract<Row, { kind: "node" }>[], selected: string | null): FileNode | null {
  return rows.find((r) => r.node.path === selected)?.node ?? null;
}

// ───────────────────────── pieces ─────────────────────────

function IconBtn({ title, onClick, children, active }: { title: string; onClick: () => void; children: React.ReactNode; active?: boolean }) {
  return (
    <button
      title={title}
      onClick={onClick}
      className={cn("flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg", active && "bg-accent/20 text-clay")}
    >
      {children}
    </button>
  );
}

function Highlighted({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <span className="font-semibold text-clay">{text.slice(i, i + q.length)}</span>
      {text.slice(i + q.length)}
    </>
  );
}

function TreeRow({
  node,
  depth,
  expanded,
  loading,
  selected,
  active,
  highlight,
  drop,
  dropping,
  onClick,
  onDoubleClick,
  onContextMenu,
}: {
  node: FileNode;
  depth: number;
  expanded: boolean;
  loading: boolean;
  selected: boolean;
  active: boolean;
  highlight: string;
  drop: { onDragOver: (e: React.DragEvent) => void; onDrop: (e: React.DragEvent) => void };
  dropping: boolean;
  onClick: () => void;
  onDoubleClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
}) {
  const git = useGitKind(node.path, node.type === "dir");
  const isDir = node.type === "dir";
  return (
    <div
      role="treeitem"
      aria-expanded={isDir ? expanded : undefined}
      aria-selected={selected}
      data-path={node.path}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG, node.path);
        e.dataTransfer.setData("text/plain", node.path);
        e.dataTransfer.effectAllowed = "copyMove";
      }}
      {...drop}
      title={node.path}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      className={cn(
        "relative flex h-[22px] cursor-pointer select-none items-center gap-1 pr-2",
        active ? "bg-hover text-fg" : "text-fg/85 hover:bg-hover/60",
        dropping && "bg-accent-2/10",
        node.ignored && "opacity-60",
        selected && !active && "outline outline-1 -outline-offset-1 outline-accent/60",
      )}
      style={{ paddingLeft: 6 + depth * INDENT }}
    >
      {depth > 0 &&
        Array.from({ length: depth }, (_, i) => (
          <span key={i} className="pointer-events-none absolute bottom-0 top-0 w-px bg-line/50" style={{ left: 12 + i * INDENT }} />
        ))}
      <span className="flex w-4 shrink-0 items-center justify-center text-faint">
        {isDir ? loading ? <Spinner className="h-2.5 w-2.5" /> : expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
      </span>
      {isDir ? <FolderIcon name={node.name} open={expanded} /> : <FileIcon name={node.name} />}
      <span className={cn("min-w-0 flex-1 truncate", git && GIT_COLOR[git], git === "deleted" && "line-through")}>
        <Highlighted text={node.name} q={highlight} />
      </span>
      {git &&
        (isDir ? (
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70", GIT_COLOR[git])} />
        ) : (
          <span className={cn("shrink-0 font-mono text-[10px] font-semibold", GIT_COLOR[git])}>{GIT_LETTER[git]}</span>
        ))}
    </div>
  );
}

function InlineInput({
  depth,
  type,
  name,
  initial,
  onSubmit,
  onCancel,
}: {
  depth: number;
  type: "file" | "dir";
  name: string;
  initial: string;
  onSubmit: (v: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // select the name without extension, like VS Code
    const dot = type === "file" ? initial.lastIndexOf(".") : -1;
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial, type]);
  const finish = (submit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (submit && value.trim() && value.trim() !== name) onSubmit(value);
    else onCancel();
  };
  const err = value.trim() ? validateName(value) : null;
  return (
    <div className="relative flex h-[22px] items-center gap-1 pr-2" style={{ paddingLeft: 6 + depth * INDENT }}>
      <span className="w-4 shrink-0" />
      {type === "dir" ? <FolderIcon name={value} /> : <FileIcon name={value || "file"} />}
      <input
        ref={ref}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            if (!err) finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
          }
        }}
        onBlur={() => finish(!err)}
        spellCheck={false}
        placeholder={type === "dir" ? "folder name" : "file name (a/b.ts creates folders)"}
        className={cn(
          "h-[20px] min-w-0 flex-1 rounded-sm border bg-elev px-1 text-[12.5px] text-fg outline-none placeholder:text-faint",
          err ? "border-err" : "border-clay",
        )}
      />
      {err && <div className="absolute left-8 right-2 top-[22px] z-10 rounded-b border border-err bg-panel px-1.5 py-0.5 text-[11px] text-err">{err}</div>}
    </div>
  );
}
