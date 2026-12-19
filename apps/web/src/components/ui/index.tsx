/**
 * Minimal shared UI kit. FROZEN API during the parallel build (shell agent may restyle internals, not signatures).
 */
import { AiMark } from "@/components/AiIcon";
import { forwardRef, useEffect, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { BookOpen, Bot, Brain, ChartColumn, Code, Compass, Cpu, Crown, FileText, FlaskConical, HardHat, Lightbulb, Package, Palette, Puzzle, Rocket, Ruler, ScanSearch, Search, Shield, Target, Wrench, Zap, type LucideIcon } from "lucide-react";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...v: ClassValue[]) {
  return twMerge(clsx(v));
}

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "icon";

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; loading?: boolean }>(
  ({ variant = "secondary", size = "md", loading, className, children, disabled, ...rest }, ref) => (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none select-none",
        size === "sm" && "h-7 px-2.5 text-xs",
        size === "md" && "h-8 px-3 text-[13px]",
        size === "icon" && "h-7 w-7",
        variant === "primary" && "bg-accent text-on-accent hover:bg-accent/85",
        variant === "secondary" && "bg-elev text-fg hover:bg-hover",
        variant === "ghost" && "text-muted hover:text-fg hover:bg-hover",
        variant === "danger" && "bg-err/15 text-err hover:bg-err/25",
        className,
      )}
      {...rest}
    >
      {loading && <Spinner className="h-3.5 w-3.5" />}
      {children}
    </button>
  ),
);

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...rest }, ref) => (
  <input
    ref={ref}
    className={cn("h-8 w-full rounded-lg bg-elev border border-line px-2.5 text-[13px] text-fg placeholder:text-faint outline-none focus:border-accent", className)}
    {...rest}
  />
));

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...rest }, ref) => (
  <textarea
    ref={ref}
    className={cn("w-full rounded-lg bg-elev border border-line px-2.5 py-2 text-[13px] text-fg placeholder:text-faint outline-none focus:border-accent resize-y", className)}
    {...rest}
  />
));

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, children, ...rest }, ref) => (
  <select ref={ref} className={cn("h-8 rounded-lg bg-elev border border-line px-2 text-[13px] text-fg outline-none focus:border-accent", className)} {...rest}>
    {children}
  </select>
));

export function Label({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mb-1">
      <div className="text-xs font-medium text-fg">{children}</div>
      {hint && <div className="text-[11px] text-muted">{hint}</div>}
    </div>
  );
}

export function Badge({ children, tone = "default", className }: { children: ReactNode; tone?: "default" | "ok" | "warn" | "err" | "accent"; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium",
        tone === "default" && "bg-elev text-muted",
        tone === "ok" && "bg-ok/12 text-ok",
        tone === "warn" && "bg-warn/12 text-warn",
        tone === "err" && "bg-err/12 text-err",
        tone === "accent" && "bg-accent/12 text-accent",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <span className={cn("inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent", className)} />;
}

export function Modal({ open, onClose, title, children, footer, width = 520 }: { open: boolean; onClose: () => void; title?: ReactNode; children: ReactNode; footer?: ReactNode; width?: number }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onMouseDown={onClose}>
      <div className="max-h-[85vh] overflow-hidden flex flex-col rounded-xl border border-line bg-panel shadow-2xl" style={{ width }} onMouseDown={(e) => e.stopPropagation()}>
        {title && <div className="px-4 py-3 border-b border-line text-sm font-semibold">{title}</div>}
        <div className="p-4 overflow-auto">{children}</div>
        {footer && <div className="px-4 py-3 border-t border-line flex justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, items, className }: { value: T; onChange: (v: T) => void; items: Array<{ value: T; label: ReactNode }>; className?: string }) {
  return (
    <div className={cn("flex items-center gap-0.5 rounded-lg bg-elev p-0.5", className)}>
      {items.map((it) => (
        <button
          key={it.value}
          onClick={() => onChange(it.value)}
          className={cn("h-6 px-2.5 rounded-md text-xs font-medium transition-colors", value === it.value ? "bg-hover text-fg" : "text-muted hover:text-fg")}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted">
      {icon && <div className="text-faint">{icon}</div>}
      <div className="text-sm font-medium text-fg">{title}</div>
      {children && <div className="text-xs max-w-sm">{children}</div>}
    </div>
  );
}

/** Stored avatars are emoji; known ones are drawn as line icons so the whole UI uses one icon style. */
const AVATAR_ICONS: Record<string, LucideIcon> = {
  "🤖": Bot, "🧠": Brain, "🦾": Cpu, "🛠️": Wrench, "🧪": FlaskConical, "🔍": Search, "🧭": Compass, "🎨": Palette, "📐": Ruler,
  "📝": FileText, "🚀": Rocket, "⚡": Zap, "👑": Crown, "🎯": Target, "🧩": Puzzle, "📦": Package, "🛡️": Shield, "💡": Lightbulb,
  "📚": BookOpen, "🕵️": ScanSearch, "👷": HardHat, "🧑‍💻": Code, "👨‍💻": Code, "📊": ChartColumn,
};

export function AgentAvatar({ avatar, size = 22, className }: { avatar: string; color?: string; size?: number; className?: string }) {
  const Icon = AVATAR_ICONS[avatar];
  return (
    <span className={cn("inline-flex shrink-0 items-center justify-center rounded-md bg-hover font-medium text-fg", className)} style={{ width: size, height: size, fontSize: size * 0.5 }}>
      {avatar.startsWith("ai:") ? <AiMark hint={avatar.slice(3)} size={Math.round(size * 0.62)} /> : Icon ? <Icon size={Math.round(size * 0.58)} strokeWidth={1.75} /> : avatar}
    </span>
  );
}

/** toast helper – shell agent wires a <Toaster/>; anyone can call toast.success(...) */
export { toast } from "sonner";
