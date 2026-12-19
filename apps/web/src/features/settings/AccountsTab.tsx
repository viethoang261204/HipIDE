import { useState, type ReactNode } from "react";
import { KeyRound, MoreHorizontal, Pencil, Plus, RefreshCw, Star, Trash2, Zap, UserRound } from "lucide-react";
import type { ProviderAccount } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { useAccounts, useSettings } from "@/stores/data";
import { Badge, Button, Empty, Input, Select, cn, toast } from "@/components/ui";
import { Card, PROVIDERS, ProviderLogo, Section, StatusBadge, confirmAction, errMsg } from "./common";
import { AddAccountWizard } from "./AddAccountWizard";

export function AccountsTab() {
  const accounts = useAccounts();
  const settings = useSettings();
  const [wizard, setWizard] = useState(false);
  const defaultId = (settings?.defaultAccountId as string | null | undefined) ?? null;

  const subs = accounts.filter((a) => a.authMode === "account");
  const keys = accounts.filter((a) => a.authMode !== "account");

  return (
    <div>
      <Section
        title="AI accounts"
        description="Kết nối tài khoản subscription (Claude Pro/Max, ChatGPT, Gemini) hoặc API key (Anthropic, OpenAI-compatible relay mua ngoài, Gemini). Agent không chọn account sẽ dùng account mặc định."
        actions={
          <Button variant="primary" onClick={() => setWizard(true)}>
            <Plus className="h-3.5 w-3.5" /> Add account
          </Button>
        }
      />

      {accounts.length === 0 ? (
        <Card className="py-10">
          <Empty icon={<KeyRound className="h-8 w-8" />} title="Chưa có account nào">
            Thêm tài khoản Claude/ChatGPT/Gemini của bạn hoặc một API key để các agent có thể chạy.
            <div className="mt-3">
              <Button variant="primary" onClick={() => setWizard(true)}>
                <Plus className="h-3.5 w-3.5" /> Add account
              </Button>
            </div>
          </Empty>
        </Card>
      ) : (
        <>
          {subs.length > 0 && (
            <Group title="Subscription accounts" icon={<UserRound className="h-3.5 w-3.5" />}>
              {subs.map((a) => (
                <AccountCard key={a.id} account={a} isDefault={a.id === defaultId} />
              ))}
            </Group>
          )}
          {keys.length > 0 && (
            <Group title="API keys" icon={<KeyRound className="h-3.5 w-3.5" />}>
              {keys.map((a) => (
                <AccountCard key={a.id} account={a} isDefault={a.id === defaultId} />
              ))}
            </Group>
          )}
        </>
      )}

      <AddAccountWizard open={wizard} onClose={() => setWizard(false)} />
    </div>
  );
}

function Group({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="mb-5">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-faint">
        {icon}
        {title}
      </div>
      <div className="grid gap-2.5 [grid-template-columns:repeat(auto-fill,minmax(360px,1fr))]">{children}</div>
    </div>
  );
}

function AccountCard({ account: a, isDefault }: { account: ProviderAccount; isDefault: boolean }) {
  const [busy, setBusy] = useState<null | "test" | "models" | "rename" | "remove" | "default" | "model">(null);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(a.label);
  const [menu, setMenu] = useState(false);
  const meta = PROVIDERS[a.kind];

  async function run<T>(kind: typeof busy, fn: () => Promise<T>, ok?: (r: T) => string | null) {
    setBusy(kind);
    try {
      const r = await fn();
      const msg = ok?.(r);
      if (msg) toast.success(msg);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  const test = () =>
    run("test", () => rpc("accounts.test", { id: a.id }), (r) =>
      r.status === "connected" ? `${r.label}: kết nối OK` : (toast.error(`${r.label}: ${r.statusMessage ?? r.status}`), null),
    );

  const saveName = () => {
    const label = name.trim();
    setRenaming(false);
    if (!label || label === a.label) return setName(a.label);
    run("rename", () => rpc("accounts.update", { id: a.id, patch: { label } }));
  };

  return (
    <Card className={cn("p-3 transition-colors hover:border-faint/60", isDefault && "border-accent/50")}>
      <div className="flex items-start gap-3">
        <ProviderLogo kind={a.kind} baseUrl={a.baseUrl} model={a.defaultModel} size={36} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {renaming ? (
              <Input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={saveName}
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveName();
                  if (e.key === "Escape") {
                    setName(a.label);
                    setRenaming(false);
                  }
                }}
                className="h-6 text-[13px]"
              />
            ) : (
              <span className="truncate text-[13px] font-semibold text-fg" onDoubleClick={() => setRenaming(true)}>
                {a.label}
              </span>
            )}
            {isDefault && (
              <Badge tone="accent">
                <Star className="h-3 w-3" /> Default
              </Badge>
            )}
          </div>
          <div className="truncate text-[11px] text-muted" title={a.options?.configDir ? `Thư mục đăng nhập: ${a.options.configDir}` : undefined}>
            {meta?.name ?? a.kind}
            {a.email && <> · {a.email}</>}
            {a.baseUrl && <> · <span className="font-mono">{a.baseUrl}</span></>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <StatusBadge status={a.status} message={a.statusMessage} />
            <Badge>{a.models.length} models</Badge>
            {a.authMode === "api-key" && !a.hasSecret && <Badge tone="warn">no key</Badge>}
          </div>
          {a.statusMessage && a.status !== "connected" && <div className={cn("mt-1.5 line-clamp-2 text-[11px]", a.status === "error" ? "text-err/90" : "text-muted")}>{a.statusMessage}</div>}
        </div>
        <div className="relative">
          <Button size="icon" variant="ghost" onClick={() => setMenu((m) => !m)}>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
          {menu && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setMenu(false)} />
              <div className="absolute right-0 top-8 z-20 w-44 rounded-lg border border-line bg-elev p-1 shadow-xl" onClick={() => setMenu(false)}>
                <MenuItem icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setRenaming(true)}>
                  Rename
                </MenuItem>
                <MenuItem icon={<Star className="h-3.5 w-3.5" />} disabled={isDefault} onClick={() => run("default", () => rpc("settings.update", { defaultAccountId: a.id }), () => `${a.label} là account mặc định`)}>
                  Set as default
                </MenuItem>
                <MenuItem
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  danger
                  onClick={() => {
                    if (!confirmAction(`Xoá account "${a.label}"? Các agent đang dùng account này sẽ chuyển về account mặc định.`)) return;
                    run("remove", () => rpc("accounts.remove", { id: a.id }), () => "Đã xoá account");
                  }}
                >
                  Remove
                </MenuItem>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2 border-t border-line pt-2.5">
        <span className="text-[11px] text-faint">Model</span>
        <Select
          className="h-7 min-w-0 flex-1 text-xs"
          value={a.defaultModel ?? ""}
          disabled={busy === "model"}
          onChange={(e) => run("model", () => rpc("accounts.update", { id: a.id, patch: { defaultModel: e.target.value } }))}
        >
          <option value="">{a.models.length ? "(provider default)" : "(no models – refresh)"}</option>
          {a.defaultModel && !a.models.some((m) => m.id === a.defaultModel) && <option value={a.defaultModel}>{a.defaultModel}</option>}
          {a.models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label || m.id}
            </option>
          ))}
        </Select>
        <Button size="sm" variant="secondary" loading={busy === "test"} onClick={test} title="Test connection">
          <Zap className="h-3.5 w-3.5" /> Test
        </Button>
        <Button
          size="icon"
          variant="ghost"
          title="Refresh models"
          disabled={busy === "models"}
          onClick={() => run("models", () => rpc("accounts.refreshModels", { id: a.id }), (r) => `${r.models.length} models`)}
        >
          <RefreshCw className={cn("h-3.5 w-3.5", busy === "models" && "animate-spin")} />
        </Button>
      </div>
    </Card>
  );
}

function MenuItem({ children, icon, onClick, danger, disabled }: { children: ReactNode; icon: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs disabled:opacity-40", danger ? "text-err hover:bg-err/10" : "text-fg hover:bg-hover")}
    >
      {icon}
      {children}
    </button>
  );
}
