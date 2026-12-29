import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Command } from "cmdk";
import {
  Blocks,
  Bot,
  ChartColumn,
  Code2,
  FileCode2,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  KeyRound,
  ListTodo,
  MessageSquare,
  Monitor,
  Moon,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Plug,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sun,
  Users,
} from "lucide-react";
import type { Settings } from "@hipide/shared";
import { Spinner, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useApp, type SettingsTab, type SidePanel } from "@/stores/app";
import { dataStore, useProjects, useThreads } from "@/stores/data";
import { openThread } from "@/lib/actions";
import { basename, dirname, shortTime } from "@/lib/format";
import { Kbd, MOD, StatusDot } from "./bits";
import { useShell } from "./shellStore";
import { newTerminal, openFilePicker } from "./MenuBar";
import { useEditor } from "@/features/editor/store";

export function CommandPalette() {
  const open = useApp((s) => s.commandPaletteOpen);
  if (!open) return null;
  return <PaletteInner />;
}

function PaletteInner() {
  const close = () => useApp.getState().setCommandPalette(false);
  const projectId = useApp((s) => s.projectId);
  const threads = useThreads(projectId);
  const projects = useProjects();
  const [search, setSearch] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);

  // server-side file search (debounced)
  useEffect(() => {
    const q = search.trim();
    if (!projectId || q.length < 2) {
      setFiles([]);
      setFilesLoading(false);
      return;
    }
    setFilesLoading(true);
    let cancelled = false;
    const t = setTimeout(() => {
      rpc("fs.findFiles", { projectId, query: q, limit: 12 })
        .then((r) => !cancelled && setFiles(r))
        .catch(() => !cancelled && setFiles([]))
        .finally(() => !cancelled && setFilesLoading(false));
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search, projectId]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  const run = (fn: () => void) => () => {
    close();
    fn();
  };

  const setPanel = (p: SidePanel) => useApp.getState().openSide(p);
  const setTheme = (theme: Settings["theme"]) =>
    dataStore.updateSettings({ theme }).catch((e) => toast.error("Could not change theme", { description: String(e?.message ?? e) }));

  const recentThreads = useMemo(() => threads.slice(0, 30), [threads]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[12vh] animate-fade" onMouseDown={close}>
      <div
        className="w-[640px] max-w-[92vw] overflow-hidden rounded-xl border border-line bg-panel shadow-2xl shadow-black/50 animate-in"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <Command label="Command palette" loop>
          <div className="flex items-center gap-2 border-b border-line px-3">
            <Search size={15} className="shrink-0 text-faint" />
            <Command.Input
              autoFocus
              value={search}
              onValueChange={setSearch}
              placeholder="Type a command, search chats or files…"
              className="h-11 flex-1 bg-transparent text-[14px] text-fg placeholder:text-faint outline-none"
            />
            {filesLoading && <Spinner className="h-3.5 w-3.5 text-faint" />}
            <Kbd>Esc</Kbd>
          </div>
          <Command.List className="max-h-[min(460px,60vh)] overflow-y-auto p-1.5">
            <Command.Empty>No results.</Command.Empty>

            <Command.Group heading="Actions">
              <Item icon={<MessageSquare size={15} />} shortcut={[MOD, "N"]} onSelect={run(() => useShell.getState().openNewThread("solo"))}>
                New chat
              </Item>
              <Item icon={<Users size={15} />} keywords={["team", "multi agent"]} onSelect={run(() => useShell.getState().openNewThread("team"))}>
                New team chat
              </Item>
              <Item icon={<FolderPlus size={15} />} keywords={["project", "open"]} onSelect={run(() => useShell.getState().setOpenFolder(true))}>
                Open folder…
              </Item>
            </Command.Group>

            {files.length > 0 && (
              <Command.Group heading="Files" forceMount>
                {files.map((p) => (
                  <Command.Item key={p} value={`file:${p}`} forceMount onSelect={run(() => useApp.getState().openFile(p))}>
                    <FileCode2 size={15} className="shrink-0 text-muted" />
                    <span className="truncate">{basename(p)}</span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-faint">{dirname(p)}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {recentThreads.length > 0 && (
              <Command.Group heading="Chats">
                {recentThreads.map((t) => (
                  <Command.Item key={t.id} value={`thread:${t.id} ${t.title}`} keywords={[t.title]} onSelect={run(() => openThread(t.id))}>
                    {t.mode === "team" ? <Users size={15} className="shrink-0 text-muted" /> : <MessageSquare size={15} className="shrink-0 text-muted" />}
                    <span className="min-w-0 flex-1 truncate">{t.title || "Untitled chat"}</span>
                    <StatusDot status={t.status} />
                    <span className="shrink-0 text-[11px] text-faint">{shortTime(t.updatedAt)}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {projects.length > 1 && (
              <Command.Group heading="Projects">
                {projects.map((p) => (
                  <Command.Item
                    key={p.id}
                    value={`project:${p.id} ${p.name} ${p.rootPath}`}
                    keywords={[p.name, "switch project"]}
                    onSelect={run(() => useApp.getState().setProject(p.id))}
                  >
                    <FolderOpen size={15} className="shrink-0 text-muted" />
                    <span className="truncate">{p.name}</span>
                    <span className="min-w-0 flex-1 truncate text-[11.5px] text-faint">{p.rootPath}</span>
                    {p.id === projectId && <span className="text-[11px] text-clay">current</span>}
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group heading="View">
              <Item icon={<FileCode2 size={15} />} shortcut={[MOD, "P"]} keywords={["open", "quick"]} onSelect={run(openFilePicker)}>
                Go to file…
              </Item>
              <Item icon={<Search size={15} />} shortcut={[MOD, "Shift", "F"]} keywords={["grep", "text"]} onSelect={run(() => useEditor.getState().focusSearch())}>
                Find in files
              </Item>
              <Item icon={<PanelBottom size={15} />} keywords={["shell", "powershell", "bash", "console"]} onSelect={run(() => newTerminal())}>
                New terminal
              </Item>
              <Item icon={<PanelBottom size={15} />} shortcut={[MOD, "Shift", "M"]} keywords={["errors", "warnings"]} onSelect={run(() => useApp.getState().openPanel("problems"))}>
                Panel: Problems
              </Item>
              <Item icon={<MessageSquare size={15} />} onSelect={run(() => useApp.getState().setView("chat"))}>
                Show chat
              </Item>
              <Item icon={<Code2 size={15} />} onSelect={run(() => useApp.getState().setView("editor"))}>
                Show editor
              </Item>
              <Item icon={<PanelLeft size={15} />} shortcut={[MOD, "B"]} onSelect={run(() => useApp.getState().toggleSidebar())}>
                Toggle sidebar
              </Item>
              <Item icon={<PanelBottom size={15} />} shortcut={[MOD, "J"]} keywords={["terminal", "shell"]} onSelect={run(() => useApp.getState().toggleBottomPanel())}>
                Toggle terminal
              </Item>
              <Item icon={<Bot size={15} />} onSelect={run(() => setPanel("agents"))}>
                Panel: Agents
              </Item>
              <Item icon={<ListTodo size={15} />} onSelect={run(() => setPanel("tasks"))}>
                Panel: Tasks
              </Item>
              <Item icon={<FolderOpen size={15} />} keywords={["explorer"]} onSelect={run(() => setPanel("files"))}>
                Panel: Files
              </Item>
              <Item icon={<FolderGit2 size={15} />} keywords={["source control", "commit"]} onSelect={run(() => setPanel("git"))}>
                Panel: Git
              </Item>
              <Item icon={<Blocks size={15} />} shortcut={[MOD, "Shift", "X"]} keywords={["plugin", "theme", "live server", "prettier"]} onSelect={run(() => setPanel("extensions"))}>
                Panel: Extensions
              </Item>
              <Item icon={<PanelRight size={15} />} shortcut={[MOD, "Alt", "B"]} keywords={["split", "beside"]} onSelect={run(() => useApp.getState().toggleChatBeside())}>
                Toggle chat next to the editor
              </Item>
            </Command.Group>

            <Command.Group heading="Settings">
              {SETTINGS_TABS.map((t) => (
                <Item key={t.tab} icon={t.icon} keywords={t.keywords} onSelect={run(() => useApp.getState().openSettings(t.tab))}>
                  Settings: {t.label}
                </Item>
              ))}
              <Item icon={<Moon size={15} />} keywords={["theme", "appearance"]} onSelect={run(() => setTheme("dark"))}>
                Theme: Dark
              </Item>
              <Item icon={<Sun size={15} />} keywords={["theme", "appearance"]} onSelect={run(() => setTheme("light"))}>
                Theme: Light
              </Item>
              <Item icon={<Monitor size={15} />} keywords={["theme", "appearance"]} onSelect={run(() => setTheme("system"))}>
                Theme: System
              </Item>
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}

const SETTINGS_TABS: Array<{ tab: SettingsTab; label: string; icon: ReactNode; keywords: string[] }> = [
  { tab: "accounts", label: "AI accounts", icon: <KeyRound size={15} />, keywords: ["api key", "provider", "login", "claude", "openai", "gemini"] },
  { tab: "usage", label: "Usage", icon: <ChartColumn size={15} />, keywords: ["tokens", "cost", "limit", "quota"] },
  { tab: "connectors", label: "Connectors", icon: <Plug size={15} />, keywords: ["google", "github", "mcp", "drive"] },
  { tab: "agents", label: "Agents", icon: <Bot size={15} />, keywords: ["team", "roles", "prompt"] },
  { tab: "general", label: "General", icon: <SlidersHorizontal size={15} />, keywords: ["preferences", "language"] },
];

function Item({
  icon,
  children,
  onSelect,
  shortcut,
  keywords,
}: {
  icon: ReactNode;
  children: ReactNode;
  onSelect: () => void;
  shortcut?: string[];
  keywords?: string[];
}) {
  return (
    <Command.Item onSelect={onSelect} keywords={keywords}>
      <span className="shrink-0 text-muted">{icon ?? <SettingsIcon size={15} />}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut && (
        <span className="flex shrink-0 gap-0.5">
          {shortcut.map((k) => (
            <Kbd key={k}>{k}</Kbd>
          ))}
        </span>
      )}
    </Command.Item>
  );
}
