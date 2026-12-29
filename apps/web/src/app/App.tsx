/**
 * HipIDE shell: resizable IDE layout, top bar, welcome screen, command palette,
 * global shortcuts, live notifications and connection banner.
 */
import { useEffect, useRef, useState } from "react";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { Toaster } from "sonner";
import { WifiOff } from "lucide-react";
import { Spinner, toast } from "@/components/ui";
import { useConnState } from "@/lib/rpc";
import { startNotifications } from "@/lib/notify";
import { SPLIT_MIN, useApp } from "@/stores/app";
import { resolveTheme, useDataLoaded, useProjects, useSettings, useThread } from "@/stores/data";
import { startNewChat } from "@/lib/actions";
import { ChatView } from "@/features/chat/ChatView";
import { EditorArea } from "@/features/editor/EditorArea";
import { BottomPanel } from "@/features/terminal/BottomPanel";
import { wireTerminalEvents } from "@/features/terminal/sessions";
import { go } from "@/features/editor/nav";
import { startProblems } from "@/features/editor/problems";
import { useEditor } from "@/features/editor/store";
import { newTerminal, openFilePicker } from "./MenuBar";
import { SettingsView } from "@/features/settings/SettingsView";
import { syncExtensions } from "@/features/extensions/store";
import { startThemes } from "@/features/extensions/themes";
import { startEditorExtensions } from "@/features/extensions/editor";
import { ActivityBar, SideBar } from "./ActivityBar";
import { TitleBar } from "./TitleBar";
import { StatusBar } from "./StatusBar";
import { ThreadHeader } from "./ThreadHeader";
import { Welcome } from "./Welcome";
import { CommandPalette } from "./CommandPalette";
import { NewThreadDialog } from "./NewThreadDialog";
import { OpenFolderDialog } from "./OpenFolderDialog";
import { useShell } from "./shellStore";
import "./shell.css";

wireTerminalEvents();

export function App() {
  useGlobalShortcuts();
  useEffect(() => startNotifications(), []);
  useEffect(() => {
    syncExtensions();
    startThemes();
    startEditorExtensions();
    startProblems();
  }, []);
  useShellBookkeeping();

  const settings = useSettings();
  const theme = resolveTheme(settings?.theme ?? "dark");

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg text-fg">
      <ReconnectBanner />
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <ActivityBar />
        <div className="min-w-0 flex-1">
          <Layout />
        </div>
      </div>
      <StatusBar />
      <CommandPalette />
      <NewThreadDialog />
      <OpenFolderDialog />
      <Toaster theme={theme} position="bottom-right" closeButton toastOptions={{ duration: 4500 }} />
    </div>
  );
}

// ───────────────────────── layout ─────────────────────────

const storage = typeof window !== "undefined" ? window.localStorage : undefined;

function Layout() {
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const bottomOpen = useApp((s) => s.bottomPanelOpen);
  const max = useApp((s) => s.panelMax);
  const center = usePanelRef();
  // folded, not removed: the chat keeps its draft and the editor its place
  useEffect(() => {
    if (bottomOpen && max) center.current?.collapse();
    else if (center.current?.isCollapsed()) center.current.expand();
  }, [bottomOpen, max, center]);

  const outerIds = [sidebarOpen && "sidebar", "main"].filter(Boolean) as string[];
  const outer = useDefaultLayout({ id: "hip-layout-outer", panelIds: outerIds, storage });
  const innerIds = bottomOpen ? ["center", "bottom"] : ["center"];
  const inner = useDefaultLayout({ id: "hip-layout-center", panelIds: innerIds, storage });

  return (
    <Group
      orientation="horizontal"
      className="h-full w-full"
      defaultLayout={outer.defaultLayout}
      onLayoutChanged={outer.onLayoutChanged}
    >
      {sidebarOpen && (
        <>
          <Panel id="sidebar" defaultSize={270} minSize={200} maxSize={640} style={{ overflow: "hidden" }} className="h-full">
            <SideBar />
          </Panel>
          <Separator className="hip-sep hip-sep-v" />
        </>
      )}
      <Panel id="main" minSize={380} style={{ overflow: "hidden" }} className="h-full">
            <Group
              orientation="vertical"
              className="h-full w-full"
              defaultLayout={inner.defaultLayout}
              onLayoutChanged={(l, ...rest) => {
                if (!useApp.getState().panelMax) inner.onLayoutChanged(l, ...rest);
              }}
            >
              <Panel id="center" panelRef={center} collapsible collapsedSize={0} minSize={160} onResize={() => {
                if (useApp.getState().panelMax && center.current && !center.current.isCollapsed()) useApp.getState().setPanelMax(false);
              }} style={{ overflow: "hidden" }} className="h-full">
                <MainView />
              </Panel>
              {bottomOpen && (
                <>
                  <Separator className="hip-sep hip-sep-h" />
                  <Panel id="bottom" defaultSize={260} minSize={110} style={{ overflow: "hidden" }} className="h-full">
                    <BottomPanel />
                  </Panel>
                </>
              )}
            </Group>
      </Panel>
    </Group>
  );
}

function MainView() {
  const view = useApp((s) => s.view);
  const beside = useApp((s) => s.chatBeside);
  const wide = useWide(SPLIT_MIN);
  const split = useDefaultLayout({ id: "hip-layout-split", panelIds: ["editor", "chat"], storage });

  if (view === "settings") return <SettingsView />;
  if (view !== "editor") return <ChatPane />;
  if (!beside || !wide) return <EditorArea />;
  return (
    <Group orientation="horizontal" className="h-full w-full" defaultLayout={split.defaultLayout} onLayoutChanged={split.onLayoutChanged}>
      <Panel id="editor" minSize={300} style={{ overflow: "hidden" }} className="h-full">
        <EditorArea />
      </Panel>
      <Separator className="hip-sep hip-sep-v" />
      <Panel id="chat" defaultSize={460} minSize={340} style={{ overflow: "hidden" }} className="h-full">
        <ChatPane />
      </Panel>
    </Group>
  );
}

function ChatPane() {
  const threadId = useApp((s) => s.threadId);
  const thread = useThread(threadId);
  const loaded = useDataLoaded();
  if (threadId && thread)
    return (
      <div className="flex h-full min-w-0 flex-col">
        <ThreadHeader key={threadId} thread={thread} />
        <div className="min-h-0 flex-1">
          <ChatView key={threadId} threadId={threadId} />
        </div>
      </div>
    );
  if (threadId && !loaded)
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  return <Welcome />;
}

function useWide(px: number) {
  const [wide, setWide] = useState(() => window.innerWidth >= px);
  useEffect(() => {
    const h = () => setWide(window.innerWidth >= px);
    window.addEventListener("resize", h);
    return () => window.removeEventListener("resize", h);
  }, [px]);
  return wide;
}

// ───────────────────────── connection banner ─────────────────────────

function ReconnectBanner() {
  const conn = useConnState();
  const [everOpen, setEverOpen] = useState(conn === "open");
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (conn === "open") {
      if (everOpen && show) toast.success("Reconnected to HipIDE server");
      setEverOpen(true);
      setShow(false);
      return;
    }
    // avoid flashing the banner during the first connect / short blips
    const t = setTimeout(() => setShow(true), everOpen ? 800 : 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn]);

  if (!show || conn === "open") return null;
  return (
    <div className="flex h-8 shrink-0 items-center justify-center gap-2 border-b border-warn/30 bg-warn/10 text-[12px] text-warn animate-slide-down">
      {conn === "connecting" ? <Spinner className="h-3 w-3" /> : <WifiOff size={13} />}
      {everOpen ? "Connection to the HipIDE server lost – reconnecting…" : "Connecting to the HipIDE server…"}
      <span className="text-warn/70">Is the server running?</span>
    </div>
  );
}

// ───────────────────────── global behaviour ─────────────────────────

function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(".xterm");
}

function useGlobalShortcuts() {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (!mod) {
        // Back, Forward, word wrap; a text field keeps its own Alt keys
        const back = e.altKey && !e.shiftKey && (key === "arrowleft" || key === "arrowright");
        const wrap = e.altKey && !e.shiftKey && e.code === "KeyZ";
        if ((!back && !wrap) || inTerminal(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        if (back) go(key === "arrowleft" ? -1 : 1);
        else {
          const { prefs, setPrefs, projects } = useEditor.getState();
          const id = useApp.getState().projectId;
          const p = id ? projects[id] : undefined;
          const prose = /\.(md|mdx|markdown|txt)$/i.test(p?.tabs.find((t) => t.key === p.active)?.path ?? "");
          setPrefs({ wrap: !(prefs.wrap ?? prose) });
        }
        return;
      }
      const app = useApp.getState();
      const term = inTerminal(e.target);
      const typing = !term && e.target instanceof Element && !!e.target.closest(".monaco-editor");
      let handled = true;

      if (key === "p" && e.shiftKey && !e.altKey) app.setCommandPalette(!app.commandPaletteOpen);
      else if (key === "p" && !e.shiftKey && !e.altKey && !term) openFilePicker();
      else if (key === "f" && e.shiftKey && !e.altKey) useEditor.getState().focusSearch();
      else if (key === "m" && e.shiftKey && !e.altKey) app.openPanel("problems", true);
      else if (e.code === "Backquote" && e.shiftKey) newTerminal();
      else if (e.code === "Backquote" && !e.altKey) app.openPanel("terminal", true);
      else if (e.code === "Digit5" && e.shiftKey && term) newTerminal(true);
      else if (e.key === "F5" && !e.shiftKey && !e.altKey) {
        app.setView("editor");
        useEditor.getState().run("run");
      } else if (key === "k" && !e.shiftKey && !e.altKey && !term && !typing) app.setCommandPalette(!app.commandPaletteOpen);
      else if ((key === "b" || e.code === "KeyB") && e.altKey) app.toggleChatBeside();
      else if (key === "e" && e.shiftKey && !e.altKey) app.openSide("files");
      else if (key === "g" && e.shiftKey && !e.altKey) app.openSide("git");
      else if (key === "x" && e.shiftKey && !e.altKey) app.openSide("extensions");
      else if (key === "b" && !e.shiftKey && !term) app.toggleSidebar();
      else if (key === "j" && !e.shiftKey && !e.altKey) app.toggleBottomPanel();
      else if (key === "n" && !e.shiftKey && !e.altKey && !term) {
        app.setCommandPalette(false);
        startNewChat();
      } else if (key === "," && !e.shiftKey && !e.altKey) app.openSettings();
      else handled = false;

      if (handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    // capture so Monaco / inputs don't swallow the app shortcuts
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);
}

/** document title, auto-pick project, "seen" markers, recent projects */
function useShellBookkeeping() {
  const loaded = useDataLoaded();
  const projects = useProjects();
  const projectId = useApp((s) => s.projectId);
  const threadId = useApp((s) => s.threadId);
  const view = useApp((s) => s.view);
  const thread = useThread(threadId);
  const lastTitle = useRef("");

  // narrow windows (VS Code side panel): start with the chat visible instead of squeezed between panels
  useEffect(() => {
    if (window.innerWidth < 640) useApp.getState().toggleSidebar(false);
  }, []);

  // ?project=<id> (VS Code extension) wins once, then leaves the URL
  useEffect(() => {
    if (!loaded) return;
    const url = new URL(window.location.href);
    const wanted = url.searchParams.get("project");
    if (!wanted || !projects.some((p) => p.id === wanted)) return;
    url.searchParams.delete("project");
    window.history.replaceState(null, "", url);
    if (useApp.getState().projectId !== wanted) useApp.getState().setProject(wanted);
  }, [loaded, projects]);

  useEffect(() => {
    if (!loaded) return;
    if (!projectId || !projects.some((p) => p.id === projectId)) {
      if (projects[0]) useApp.getState().setProject(projects[0].id);
      else if (projectId) useApp.getState().setProject(null);
    }
  }, [loaded, projects, projectId]);

  useEffect(() => {
    if (projectId) useShell.getState().touchProject(projectId);
  }, [projectId]);

  useEffect(() => {
    if (thread && (view === "chat" || (view === "editor" && useApp.getState().chatBeside && window.innerWidth >= SPLIT_MIN))) useShell.getState().markSeen(thread.id, thread.updatedAt);
  }, [thread, view]);

  useEffect(() => {
    const busy = thread && thread.status !== "idle" ? "● " : "";
    const title = view === "settings" ? "Settings · HipIDE" : thread ? `${busy}${thread.title || "Untitled chat"} · HipIDE` : "HipIDE";
    if (title !== lastTitle.current) {
      document.title = title;
      lastTitle.current = title;
    }
  }, [thread, view]);
}
