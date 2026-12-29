/** Back / Forward through the places visited in the editor, like the arrows in VS Code's title bar. */
import { create } from "zustand";
import type { ID } from "@hipide/shared";
import { useApp } from "@/stores/app";

interface Place {
  projectId: ID;
  path: string;
  line: number;
}
const NEAR = 10;
const MAX = 50;

export const useNav = create<{ places: Place[]; at: number }>()(() => ({ places: [], at: -1 }));
let jumping: { to: Place; until: number } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

const near = (a: Place | undefined, b: Place) => !!a && a.projectId === b.projectId && a.path === b.path && Math.abs(a.line - b.line) < NEAR;

/** the cursor rests here */
export function visit(place: Place) {
  clearTimeout(timer);
  // opening a file moves the cursor more than once
  timer = setTimeout(() => {
    if (jumping) {
      const there = near(jumping.to, place);
      if (!there && Date.now() < jumping.until) return;
      jumping = null;
      if (there) return;
    }
    const { places, at } = useNav.getState();
    if (near(places[at], place)) {
      useNav.setState({ places: places.map((p, i) => (i === at ? place : p)) });
      return;
    }
    const next = [...places.slice(0, at + 1), place].slice(-MAX);
    useNav.setState({ places: next, at: next.length - 1 });
  }, 150);
}

export function go(step: 1 | -1) {
  clearTimeout(timer);
  const { places, at } = useNav.getState();
  const to = places[at + step];
  if (!to) return;
  jumping = { to, until: Date.now() + 1500 };
  useNav.setState({ at: at + step });
  const app = useApp.getState();
  if (app.projectId !== to.projectId) app.setProject(to.projectId);
  app.openFile(to.path, { line: to.line });
}
