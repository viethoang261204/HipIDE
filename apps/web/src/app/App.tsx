/**
 * HipIDE shell: resizable IDE layout, top bar, welcome screen, command palette,
 * global shortcuts, live notifications and connection banner.
 */
import { useEffect, useRef, useState } from "react";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { Toaster } from "sonner";
import { WifiOff } from "lucide-react";
import { Spinner, toast } from "@/components/ui";
import { onEvent, useConnState } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { dataStore, resolveTheme, useDataLoaded, useProjects, useSettings, useThread } from "@/stores/data";
import { openThread, startNewChat } from "@/lib/actions";
import { ChatView } from "@/features/chat/ChatView";
import { EditorArea } from "@/features/editor/EditorArea";
import { TerminalPanel } from "@/features/terminal/TerminalPanel";
import { SettingsView } from "@/features/settings/SettingsView";
import { Sidebar } from "./Sidebar";
import { TopBar, toggleRightPanel, useVisibleRightPanel } from "./TopBar";
import { RightPanel } from "./RightPanel";
import { Welcome } from "./Welcome";
import { CommandPalette } from "./CommandPalette";
import { NewThreadDialog } from "./NewThreadDialog";
import { OpenFolderDialog } from "./OpenFolderDialog";
import { useShell } from "./shellStore";
import "./shell.css";

export function App() {
  useGlobalShortcuts();
  useLiveNotifications();
  useShellBookkeeping();

  const settings = useSettings();
  const theme = resolveTheme(settings?.theme ?? "dark");

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-bg text-fg">
      <ReconnectBanner />
      <div className="min-h-0 flex-1">
        <Layout />
      </div>
      <CommandPalette />
      <NewThreadDialog />
      <OpenFolderDialog />
      <Toaster theme={theme} richColors position="bottom-right" closeButton toastOptions={{ duration: 4500 }} />
    </div>
  );
}

// ───────────────────────── layout ─────────────────────────

const storage = typeof window !== "undefined" ? window.localStorage : undefined;

function Layout() {
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const rightPanel = useVisibleRightPanel();
  const bottomOpen = useApp((s) => s.bottomPanelOpen);

  const outerIds = [sidebarOpen && "sidebar", "main", rightPanel && "right"].filter(Boolean) as string[];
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
          <Panel id="sidebar" defaultSize={260} minSize={200} maxSize={440} style={{ overflow: "hidden" }} className="h-full">
            <Sidebar />
          </Panel>
          <Separator className="hip-sep hip-sep-v" />
        </>
      )}
      <Panel id="main" minSize={380} style={{ overflow: "hidden" }} className="h-full">
        <div className="flex h-full min-w-0 flex-col">
          <TopBar />
          <div className="min-h-0 flex-1">
            <Group
              orientation="vertical"
              className="h-full w-full"
              defaultLayout={inner.defaultLayout}
              onLayoutChanged={inner.onLayoutChanged}
            >
              <Panel id="center" minSize={160} style={{ overflow: "hidden" }} className="h-full">
                <MainView />
              </Panel>
              {bottomOpen && (
                <>
                  <Separator className="hip-sep hip-sep-h" />
                  <Panel id="bottom" defaultSize={260} minSize={110} style={{ overflow: "hidden" }} className="h-full">
                    <TerminalPanel />
                  </Panel>
                </>
              )}
            </Group>
          </div>
        </div>
      </Panel>
      {rightPanel && (
        <>
          <Separator className="hip-sep hip-sep-v" />
          <Panel id="right" defaultSize={340} minSize={260} maxSize={720} style={{ overflow: "hidden" }} className="h-full">
            <RightPanel tab={rightPanel} />
          </Panel>
        </>
      )}
    </Group>
  );
}

function MainView() {
  const view = useApp((s) => s.view);
  const threadId = useApp((s) => s.threadId);
  const thread = useThread(threadId);
  const loaded = useDataLoaded();

  if (view === "settings") return <SettingsView />;
  if (view === "editor") return <EditorArea />;
  if (threadId && thread) return <ChatView key={threadId} threadId={threadId} />;
  if (threadId && !loaded)
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner />
      </div>
    );
  return <Welcome />;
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
      if (!mod) return;
      const key = e.key.toLowerCase();
      const app = useApp.getState();
      const term = inTerminal(e.target);
      let handled = true;

      if (key === "p" && e.shiftKey && !e.altKey) app.setCommandPalette(!app.commandPaletteOpen);
      else if (key === "k" && !e.shiftKey && !e.altKey && !term) app.setCommandPalette(!app.commandPaletteOpen);
      else if ((key === "b" || e.code === "KeyB") && e.altKey) toggleRightPanel();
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

function isViewingThread(threadId: string | undefined): boolean {
  if (!threadId) return false;
  const app = useApp.getState();
  return app.threadId === threadId && app.view === "chat" && document.visibilityState === "visible";
}

function useLiveNotifications() {
  useEffect(() => {
    const offNotify = onEvent("notify", (n) => {
      const opts = {
        description: n.body,
        action:
          n.threadId && !isViewingThread(n.threadId) ? { label: "Open", onClick: () => openThread(n.threadId!) } : undefined,
      };
      if (n.level === "success") toast.success(n.title, opts);
      else if (n.level === "warning") toast.warning(n.title, opts);
      else if (n.level === "error") toast.error(n.title, opts);
      else toast.info(n.title, opts);
    });

    const offApproval = onEvent("approval.requested", (a) => {
      if (isViewingThread(a.threadId)) return; // shown inline in the chat
      const agent = dataStore.get().agents.find((x) => x.id === a.agentId);
      const thread = dataStore.get().threads[a.threadId];
      toast.warning(`${agent?.name ?? "An agent"} needs approval`, {
        id: `approval:${a.id}`,
        description: `${a.summary || a.tool}${thread ? ` · ${thread.title}` : ""}`,
        duration: 15_000,
        action: { label: "Review", onClick: () => openThread(a.threadId) },
      });
    });
    const offResolved = onEvent("approval.resolved", ({ id }) => toast.dismiss(`approval:${id}`));

    return () => {
      offNotify();
      offApproval();
      offResolved();
    };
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
    if (window.innerWidth >= 900) return;
    useApp.getState().setRightPanel(null);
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
    if (thread && view === "chat") useShell.getState().markSeen(thread.id, thread.updatedAt);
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
