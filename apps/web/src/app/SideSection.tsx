import { useRef, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/components/ui";
import { useShell } from "./shellStore";

/** A foldable block of the side bar; remembers whether it is folded and, when `resizable`, how tall it is. */
export function SideSection({
  id,
  title,
  extra,
  grow,
  defaultFolded = false,
  resizable,
  children,
}: {
  id: string;
  title: string;
  extra?: ReactNode;
  /** take the space that is left */
  grow?: boolean;
  defaultFolded?: boolean;
  resizable?: boolean;
  children: ReactNode;
}) {
  const open = useShell((s) => !(s.folded[id] ?? defaultFolded));
  const height = useShell((s) => s.heights[id] ?? 200);
  const box = useRef<HTMLElement>(null);
  const sized = open && resizable && !grow;
  return (
    <section
      ref={box}
      className={cn("relative flex min-h-0 flex-col border-t border-line", grow && open ? "flex-1" : sized ? "min-h-[64px]" : "shrink-0")}
      style={sized ? { flex: `0 1 ${height}px` } : undefined}
    >
      {sized && (
        <div
          className="absolute inset-x-0 -top-[3px] z-10 h-[6px] cursor-row-resize hover:bg-accent-2/60"
          onPointerDown={(e) => {
            e.preventDefault();
            const el = e.currentTarget;
            el.setPointerCapture(e.pointerId);
            const from = { y: e.clientY, h: box.current!.offsetHeight };
            const move = (m: PointerEvent) => useShell.getState().setHeight(id, Math.max(64, Math.min(from.h + from.y - m.clientY, window.innerHeight - 200)));
            el.addEventListener("pointermove", move);
            el.addEventListener("lostpointercapture", () => el.removeEventListener("pointermove", move), { once: true });
          }}
        />
      )}
      <div className="flex h-8 shrink-0 items-center gap-2 pr-3">
        <button aria-expanded={open} onClick={() => useShell.getState().setFold(id, open)} className="flex h-full min-w-0 flex-1 items-center gap-1 pl-2 text-left text-[11.5px] font-semibold text-muted hover:text-fg">
          <ChevronDown size={14} className={cn("shrink-0", !open && "-rotate-90")} />
          <span className="truncate">{title}</span>
        </button>
        {open && extra}
      </div>
      {open && children}
    </section>
  );
}
