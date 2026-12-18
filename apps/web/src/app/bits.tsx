/** Small shell building blocks: status dots, avatar stacks, popovers, kbd hints, confirm dialog. */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { AgentProfile, ThreadStatus } from "@hipide/shared";
import { AgentAvatar, Button, Modal, cn } from "@/components/ui";

export function StatusDot({ status, className }: { status: ThreadStatus; className?: string }) {
  if (status === "idle") return null;
  return (
    <span className={cn("relative inline-flex h-2 w-2 shrink-0", className)} title={statusLabel(status)}>
      {status === "running" && <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent-2 opacity-60" />}
      <span
        className={cn(
          "relative inline-flex h-2 w-2 rounded-full",
          status === "running" && "bg-accent-2",
          status === "waiting-approval" && "bg-warn animate-pulse",
          status === "error" && "bg-err",
        )}
      />
    </span>
  );
}

export function statusLabel(s: ThreadStatus): string {
  return s === "running" ? "Running" : s === "waiting-approval" ? "Waiting for approval" : s === "error" ? "Error" : "Idle";
}

export function AvatarStack({ agents, max = 4, size = 20 }: { agents: AgentProfile[]; max?: number; size?: number }) {
  const shown = agents.slice(0, max);
  const rest = agents.length - shown.length;
  return (
    <div className="flex items-center -space-x-1.5">
      {shown.map((a) => (
        <span key={a.id} title={`${a.name} · ${a.role}`} className="rounded-full ring-2 ring-panel">
          <AgentAvatar avatar={a.avatar} color={a.color} size={size} />
        </span>
      ))}
      {rest > 0 && (
        <span
          className="inline-flex items-center justify-center rounded-full bg-elev text-[10px] font-medium text-muted ring-2 ring-panel"
          style={{ width: size, height: size }}
        >
          +{rest}
        </span>
      )}
    </div>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={cn("inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-line bg-elev px-1 font-sans text-[10px] font-medium text-faint", className)}>
      {children}
    </kbd>
  );
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const MOD = isMac ? "⌘" : "Ctrl";

/** Click-to-open popover anchored under its trigger; closes on outside click / Escape. */
export function Popover({
  trigger,
  children,
  align = "start",
  className,
  open: openProp,
  onOpenChange,
}: {
  trigger: (p: { open: boolean; toggle: () => void }) => ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
  align?: "start" | "end";
  className?: string;
  open?: boolean;
  onOpenChange?: (o: boolean) => void;
}) {
  const [inner, setInner] = useState(false);
  const open = openProp ?? inner;
  const setOpen = (o: boolean) => {
    setInner(o);
    onOpenChange?.(o);
  };
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: globalThis.MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const close = () => setOpen(false);
  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen(!open) })}
      {open && (
        <div
          className={cn(
            "absolute top-full z-40 mt-1 min-w-[220px] overflow-hidden rounded-xl border border-line bg-panel p-1 shadow-2xl shadow-black/40 animate-in",
            align === "start" ? "left-0" : "right-0",
            className,
          )}
        >
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </div>
  );
}

export function MenuItem({
  icon,
  children,
  onClick,
  active,
  danger,
  hint,
}: {
  icon?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  danger?: boolean;
  hint?: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] transition-colors",
        danger ? "text-err hover:bg-err/10" : "text-fg hover:bg-hover",
        active && "bg-hover",
      )}
    >
      {icon && <span className={cn("shrink-0", danger ? "text-err" : "text-muted")}>{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <span className="shrink-0 text-[11px] text-faint">{hint}</span>}
    </button>
  );
}

export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = "Confirm",
  danger,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            autoFocus
            variant={danger ? "danger" : "primary"}
            loading={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
                onClose();
              } finally {
                setBusy(false);
              }
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-[13px] text-muted">{children}</div>
    </Modal>
  );
}

export function IconButton({
  children,
  title,
  onClick,
  active,
  className,
}: {
  children: ReactNode;
  title?: string;
  onClick?: (e: MouseEvent) => void;
  active?: boolean;
  className?: string;
}) {
  return (
    <button
      title={title}
      aria-label={title}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg",
        active && "bg-hover text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}
