import type { ReactNode } from "react";
import { Bot, ChartColumn, KeyRound, Plug, Settings2, X } from "lucide-react";
import { useApp, type SettingsTab } from "@/stores/app";
import { useAccounts, useConnectors } from "@/stores/data";
import { AgentsManager } from "@/features/agents/AgentsManager";
import { Button, cn } from "@/components/ui";
import { AccountsTab } from "./AccountsTab";
import { ConnectorsTab } from "./ConnectorsTab";
import { GeneralTab } from "./GeneralTab";
import { UsageTab } from "./UsageTab";

const TABS: Array<{ id: SettingsTab; label: string; desc: string; icon: ReactNode }> = [
  { id: "accounts", label: "Accounts", desc: "AI providers & subscriptions", icon: <KeyRound className="h-4 w-4" /> },
  { id: "usage", label: "Usage", desc: "Token, giá, hạn mức gói", icon: <ChartColumn className="h-4 w-4" /> },
  { id: "connectors", label: "Connectors", desc: "Google, GitHub, MCP", icon: <Plug className="h-4 w-4" /> },
  { id: "agents", label: "Agents", desc: "Team members", icon: <Bot className="h-4 w-4" /> },
  { id: "general", label: "General", desc: "Theme, parallelism", icon: <Settings2 className="h-4 w-4" /> },
];

export function SettingsView() {
  const tab = useApp((s) => s.settingsTab);
  const openSettings = useApp((s) => s.openSettings);
  const setView = useApp((s) => s.setView);
  const accounts = useAccounts();
  const connectors = useConnectors();

  const counts: Partial<Record<SettingsTab, { n: number; bad: boolean }>> = {
    accounts: { n: accounts.length, bad: accounts.some((a) => a.status === "error") },
    connectors: { n: connectors.length, bad: connectors.some((c) => c.enabled && c.status === "error") },
  };
  const current = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div className="flex h-full min-h-0 bg-bg">
      <nav className="flex w-56 shrink-0 flex-col border-r border-line bg-panel p-2">
        <div className="px-2 pb-3 pt-1.5 text-[11px] font-medium text-faint">Settings</div>
        {TABS.map((t) => {
          const c = counts[t.id];
          return (
            <button
              key={t.id}
              onClick={() => openSettings(t.id)}
              className={cn(
                "group mb-0.5 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                tab === t.id ? "bg-hover text-fg" : "text-muted hover:bg-hover/60 hover:text-fg",
              )}
            >
              <span className={cn(tab === t.id ? "text-clay" : "text-faint group-hover:text-muted")}>{t.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{t.label}</span>
                <span className="block truncate text-[10px] text-faint">{t.desc}</span>
              </span>
              {c && c.n > 0 && (
                <span className={cn("rounded px-1.5 text-[10px] font-medium", c.bad ? "bg-err/15 text-err" : "bg-elev text-muted")}>{c.n}</span>
              )}
            </button>
          );
        })}
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-6">
          <span className="text-clay">{current.icon}</span>
          <h1 className="text-sm font-semibold">{current.label}</h1>
          <span className="text-xs text-faint">{current.desc}</span>
          <span className="flex-1" />
          <Button size="icon" variant="ghost" title="Close settings" onClick={() => setView("chat")}>
            <X className="h-4 w-4" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className={cn("mx-auto px-6 py-5", tab === "agents" ? "max-w-6xl" : "max-w-4xl")}>
            {tab === "accounts" && <AccountsTab />}
            {tab === "usage" && <UsageTab />}
            {tab === "connectors" && <ConnectorsTab />}
            {tab === "agents" && <AgentsManager />}
            {tab === "general" && <GeneralTab />}
          </div>
        </div>
      </div>
    </div>
  );
}

export default SettingsView;
