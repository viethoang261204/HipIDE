import { useLayoutEffect, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/components/ui";

export type MenuItem =
  | {
      label: ReactNode;
      icon?: ReactNode;
      shortcut?: string;
      danger?: boolean;
      disabled?: boolean;
      onClick: () => void;
    }
  | "sep";

export interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

/** Fixed-position context menu; closes on outside click, Escape, scroll, resize or window blur. `owner` handles its own clicks. */
export function ContextMenu({ menu, onClose, owner }: { menu: MenuState | null; onClose: () => void; owner?: RefObject<HTMLElement | null> }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [sel, setSel] = useState(-1);

  useLayoutEffect(() => {
    if (!menu) return setPos(null);
    const el = ref.current;
    const w = el?.offsetWidth ?? 200;
    const h = el?.offsetHeight ?? 200;
    setPos({
      x: Math.max(4, Math.min(menu.x, window.innerWidth - w - 4)),
      y: Math.max(4, Math.min(menu.y, window.innerHeight - h - 4)),
    });
    setSel(-1);
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = () => onClose();
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !owner?.current?.contains(e.target as Node)) onClose();
    };
    const actionable = menu.items.map((it, i) => (it !== "sep" && !it.disabled ? i : -1)).filter((i) => i >= 0);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSel((cur) => {
          const at = actionable.indexOf(cur);
          if (e.key === "ArrowDown") return actionable[(at + 1) % actionable.length] ?? -1;
          return actionable[(at - 1 + actionable.length) % actionable.length] ?? -1;
        });
      } else if (e.key === "Enter") {
        setSel((cur) => {
          const it = menu.items[cur];
          if (it && it !== "sep" && !it.disabled) {
            e.preventDefault();
            onClose();
            it.onClick();
          }
          return cur;
        });
      }
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    window.addEventListener("wheel", close, { passive: true });
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("wheel", close);
    };
  }, [menu, onClose, owner]);

  if (!menu) return null;
  return createPortal(
    <div
      ref={ref}
      role="menu"
      className="fixed z-[60] min-w-[190px] rounded-lg border border-line bg-panel py-1 text-[12.5px] shadow-2xl"
      style={{ left: pos?.x ?? menu.x, top: pos?.y ?? menu.y, visibility: pos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((it, i) =>
        it === "sep" ? (
          <div key={i} className="my-1 h-px bg-line" />
        ) : (
          <button
            key={i}
            role="menuitem"
            disabled={it.disabled}
            onMouseEnter={() => setSel(i)}
            onClick={() => {
              onClose();
              it.onClick();
            }}
            className={cn(
              "flex w-full items-center gap-2 px-2.5 py-1 text-left disabled:opacity-40",
              it.danger ? "text-err" : "text-fg",
              sel === i && !it.disabled && (it.danger ? "bg-err/15" : "bg-accent/20"),
            )}
          >
            <span className="flex w-4 shrink-0 justify-center text-muted">{it.icon}</span>
            <span className="flex-1 truncate">{it.label}</span>
            {it.shortcut && <span className="ml-4 text-[11px] text-faint">{it.shortcut}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}
