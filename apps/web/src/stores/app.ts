/**
 * Global UI state shared across features. FROZEN shape during the parallel build
 * (features keep their own stores in features/<name>/store.ts).
 */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ID } from "@hipide/shared";

export type MainView = "chat" | "editor" | "settings";
export type RightPanel = "agents" | "tasks" | "files" | "git" | null;
export type SettingsTab = "accounts" | "connectors" | "agents" | "general";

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
  rightPanel: RightPanel;
  bottomPanelOpen: boolean;
  sidebarOpen: boolean;
  settingsTab: SettingsTab;
  commandPaletteOpen: boolean;
  /** set by anyone (chat diff card, search…) – the editor feature consumes it */
  openFileRequest: OpenFileRequest | null;

  setProject(id: ID | null): void;
  setThread(id: ID | null): void;
  setView(v: MainView): void;
  setRightPanel(p: RightPanel): void;
  toggleBottomPanel(open?: boolean): void;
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
      rightPanel: "agents",
      bottomPanelOpen: false,
      sidebarOpen: true,
      settingsTab: "accounts",
      commandPaletteOpen: false,
      openFileRequest: null,

      setProject: (id) => set({ projectId: id, threadId: null }),
      setThread: (id) => set({ threadId: id, view: "chat" }),
      setView: (view) => set({ view }),
      setRightPanel: (rightPanel) => set({ rightPanel }),
      toggleBottomPanel: (open) => set((s) => ({ bottomPanelOpen: open ?? !s.bottomPanelOpen })),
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
        rightPanel: s.rightPanel,
        bottomPanelOpen: s.bottomPanelOpen,
        sidebarOpen: s.sidebarOpen,
      }),
    },
  ),
);
