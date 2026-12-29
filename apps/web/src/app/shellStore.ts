/** Shell-local UI state: dialogs, "seen" markers for unread dots, recent projects. */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ID, ThreadMode } from "@hipide/shared";

interface ShellState {
  newThread: { open: boolean; mode: ThreadMode };
  openFolder: boolean;
  /** threadId → last updatedAt the user has seen */
  seen: Record<ID, number>;
  /** project ids, most recent first */
  recentProjects: ID[];
  /** side bar blocks and chat groups the user folded */
  folded: Record<string, boolean>;
  /** heights the user dragged side bar blocks to */
  heights: Record<string, number>;
  /** list the chats of every project */
  allProjects: boolean;
  /** account shown in the side bar; null = pick one */
  sideAccount: ID | null;

  openNewThread(mode?: ThreadMode): void;
  closeNewThread(): void;
  setOpenFolder(open: boolean): void;
  markSeen(threadId: ID, at: number): void;
  touchProject(id: ID): void;
  toggleFold(id: string): void;
  setFold(id: string, folded: boolean): void;
  setHeight(id: string, px: number): void;
}

export const useShell = create<ShellState>()(
  persist(
    (set) => ({
      newThread: { open: false, mode: "solo" },
      openFolder: false,
      seen: {},
      recentProjects: [],
      folded: {},
      heights: {},
      allProjects: false,
      sideAccount: null,

      openNewThread: (mode = "solo") => set({ newThread: { open: true, mode } }),
      closeNewThread: () => set((s) => ({ newThread: { ...s.newThread, open: false } })),
      setOpenFolder: (openFolder) => set({ openFolder }),
      markSeen: (threadId, at) =>
        set((s) => {
          if ((s.seen[threadId] ?? 0) >= at) return s;
          const seen = { ...s.seen, [threadId]: at };
          const keys = Object.keys(seen);
          if (keys.length > 500) {
            // drop the oldest markers
            keys.sort((a, b) => seen[a]! - seen[b]!).slice(0, keys.length - 500).forEach((k) => delete seen[k]);
          }
          return { seen };
        }),
      touchProject: (id) => set((s) => ({ recentProjects: [id, ...s.recentProjects.filter((x) => x !== id)].slice(0, 20) })),
      toggleFold: (id) => set((s) => ({ folded: { ...s.folded, [id]: !s.folded[id] } })),
      setFold: (id, folded) => set((s) => ({ folded: { ...s.folded, [id]: folded } })),
      setHeight: (id, px) => set((s) => ({ heights: { ...s.heights, [id]: px } })),
    }),
    {
      name: "hipide-shell",
      partialize: (s) => ({ seen: s.seen, recentProjects: s.recentProjects, folded: s.folded, heights: s.heights, allProjects: s.allProjects, sideAccount: s.sideAccount }),
    },
  ),
);
