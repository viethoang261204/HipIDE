import { useState, type ReactNode } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import type { ConnStatus, ProviderKind } from "@hipide/shared";
import { Badge, Input, cn, toast } from "@/components/ui";

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

export interface ProviderMeta {
  name: string;
  short: string;
  color: string;
  subtitle: string;
}

export const PROVIDERS: Record<ProviderKind, ProviderMeta> = {
  "anthropic-api": { name: "Anthropic API", short: "A", color: "#d97757", subtitle: "Claude qua API key" },
  "openai-compat": { name: "OpenAI-compatible", short: "AI", color: "#10a37f", subtitle: "OpenAI / OpenRouter / relay mua ngoài" },
  "gemini-api": { name: "Gemini API", short: "G", color: "#4285f4", subtitle: "Google AI Studio key" },
  "claude-code": { name: "Claude (Pro/Max)", short: "C", color: "#d97757", subtitle: "Tài khoản Claude qua Claude Code" },
  "codex-cli": { name: "ChatGPT (Codex)", short: "GP", color: "#10a37f", subtitle: "Tài khoản ChatGPT qua Codex CLI" },
  "gemini-cli": { name: "Google Gemini", short: "Gm", color: "#4285f4", subtitle: "Tài khoản Google qua Gemini CLI" },
};

export function ProviderLogo({ kind, size = 32 }: { kind: ProviderKind; size?: number }) {
  const m = PROVIDERS[kind] ?? { short: "?", color: "#555" };
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-lg font-bold text-white shadow-inner"
      style={{ width: size, height: size, background: `linear-gradient(135deg, ${m.color}, ${m.color}aa)`, fontSize: size * 0.38 }}
    >
      {m.short}
    </span>
  );
}

export function statusTone(s: ConnStatus): "ok" | "warn" | "err" | "default" {
  return s === "connected" ? "ok" : s === "error" ? "err" : s === "disconnected" ? "warn" : "default";
}

const STATUS_LABEL: Record<ConnStatus, string> = {
  connected: "Connected",
  disconnected: "Disconnected",
  error: "Error",
  unknown: "Unknown",
};

export function StatusBadge({ status, message }: { status: ConnStatus; message?: string }) {
  return (
    <span title={message} className="inline-flex">
      <Badge tone={statusTone(status)}>
        <span className={cn("h-1.5 w-1.5 rounded-full", status === "connected" ? "bg-ok" : status === "error" ? "bg-err" : status === "disconnected" ? "bg-warn" : "bg-faint")} />
        {STATUS_LABEL[status] ?? status}
      </Badge>
    </span>
  );
}

export function CopyButton({ text, className, label }: { text: string; className?: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={cn("inline-flex items-center gap-1 rounded-md px-1.5 h-6 text-[11px] text-muted hover:text-fg hover:bg-hover", className)}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          toast.error("Không copy được – hãy copy thủ công");
        }
      }}
      title="Copy"
    >
      {done ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
      {label}
    </button>
  );
}

export function SecretInput({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; placeholder?: string; autoFocus?: boolean }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        className="pr-8 font-mono"
      />
      <button type="button" className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-faint hover:text-fg" onClick={() => setShow((s) => !s)} title={show ? "Ẩn" : "Hiện"}>
        {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

export function Section({ title, description, actions, children, icon }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode; icon?: ReactNode }) {
  return (
    <section className="mb-6">
      <div className="mb-2.5 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-fg">
            {icon}
            {title}
          </h2>
          {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("rounded-xl border border-line bg-panel", className)}>{children}</div>;
}

export function Switch({ checked, onChange, disabled }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn("relative h-4.5 w-8 shrink-0 rounded-full border transition-colors disabled:opacity-50", checked ? "bg-accent border-accent" : "bg-elev border-line")}
      style={{ height: 18 }}
    >
      <span className={cn("absolute top-1/2 h-3 w-3 -translate-y-1/2 rounded-full bg-white transition-all", checked ? "left-[15px]" : "left-[2px]")} />
    </button>
  );
}

/** parse "KEY=VALUE" lines */
export function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function fmtKv(o: Record<string, unknown> | undefined): string {
  if (!o) return "";
  return Object.entries(o)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join("\n");
}

export function confirmAction(message: string): boolean {
  return window.confirm(message);
}
