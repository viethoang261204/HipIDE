/**
 * Global UI state shared across features. FROZEN shape during the parallel build
 * (features keep their own stores in features/<name>/store.ts).
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ID } from "@hipide/shared";

export type MainView = "chat" | "editor" | "settings";
/** what the side bar shows, picked in the activity bar */
export type SidePanel = "chats" | "files" | "search" | "git" | "tasks" | "agents" | "extensions";
/** tabs of the panel under the editor */
export type PanelTab = "problems" | "terminal" | "ports";
export type SettingsTab = "accounts" | "usage" | "connectors" | "agents" | "general";

/** narrower than this, the chat is not shown next to the editor */
export const SPLIT_MIN = 1000;

export interface OpenFileRequest {
  path: string;
  line?: number;
  /** show as diff vs HEAD */
  diff?: boolean;
  nonce: number;
}

interface AppState {
  projectId: ID | null;
  threadId: ID | null;
  view: MainView;
  side: SidePanel;
  /** keep the chat next to the editor */
  chatBeside: boolean;
  bottomPanelOpen: boolean;
  panelTab: PanelTab;
  /** the panel covers the editor */
  panelMax: boolean;
  sidebarOpen: boolean;
  settingsTab: SettingsTab;
  commandPaletteOpen: boolean;
  /** set by anyone (chat diff card, search…) – the editor feature consumes it */
  openFileRequest: OpenFileRequest | null;

  setProject(id: ID | null): void;
  setThread(id: ID | null): void;
  setView(v: MainView): void;
  openSide(p: SidePanel): void;
  toggleChatBeside(): void;
  toggleBottomPanel(open?: boolean): void;
  /** open the panel on a tab; pressing the key of the tab on screen closes it */
  openPanel(tab: PanelTab, toggle?: boolean): void;
  setPanelMax(max: boolean): void;
  toggleSidebar(open?: boolean): void;
  openSettings(tab?: SettingsTab): void;
  setCommandPalette(open: boolean): void;
  openFile(path: string, opts?: { line?: number; diff?: boolean }): void;
}

export const useApp = create<AppState>()(
  persist(
    (set) => ({
      projectId: null,
      threadId: null,
      view: "chat",
      side: "chats",
      chatBeside: true,
      bottomPanelOpen: false,
      panelTab: "terminal",
      panelMax: false,
      sidebarOpen: true,
      settingsTab: "accounts",
      commandPaletteOpen: false,
      openFileRequest: null,

      setProject: (id) => set({ projectId: id, threadId: null }),
      // with the chat next to the editor, keep the file on screen
      setThread: (id) => set((s) => ({ threadId: id, view: s.view === "editor" && s.chatBeside && window.innerWidth >= SPLIT_MIN ? "editor" : "chat" })),
      setView: (view) => set({ view }),
      openSide: (side) => set({ side, sidebarOpen: true }),
      toggleChatBeside: () => set((s) => ({ chatBeside: !s.chatBeside })),
      toggleBottomPanel: (open) => set((s) => ({ bottomPanelOpen: open ?? !s.bottomPanelOpen, panelMax: false })),
      openPanel: (panelTab, toggle) =>
        set((s) => (toggle && s.bottomPanelOpen && s.panelTab === panelTab ? { bottomPanelOpen: false, panelMax: false } : { panelTab, bottomPanelOpen: true })),
      setPanelMax: (panelMax) => set({ panelMax }),
      toggleSidebar: (open) => set((s) => ({ sidebarOpen: open ?? !s.sidebarOpen })),
      openSettings: (tab) => set((s) => ({ view: "settings", settingsTab: tab ?? s.settingsTab })),
      setCommandPalette: (commandPaletteOpen) => set({ commandPaletteOpen }),
      openFile: (path, opts) =>
        set({ view: "editor", openFileRequest: { path, line: opts?.line, diff: opts?.diff, nonce: Date.now() } }),
    }),
    {
      name: "hipide-app",
      partialize: (s) => ({
        projectId: s.projectId,
        threadId: s.threadId,
        view: s.view === "editor" ? ("editor" as const) : ("chat" as const),
        side: s.side,
        panelTab: s.panelTab,
        chatBeside: s.chatBeside,
        bottomPanelOpen: s.bottomPanelOpen,
        sidebarOpen: s.sidebarOpen,
      }),
    },
  ),
);
