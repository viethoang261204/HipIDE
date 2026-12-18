import { useEffect, useMemo, useState } from "react";
import type { AgentProfile, ID, RpcResult } from "@hipide/shared";
import { AlertTriangle, Copy, Crown, LayoutTemplate, Pencil, Plus, Search, Trash2, User, Users } from "lucide-react";
import { AgentAvatar, Badge, Button, Empty, Input, Label, Modal, Select, Spinner, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useApp } from "@/stores/app";
import { useAccounts, useAgents, useSettings } from "@/stores/data";
import { AgentEditor, Toggle } from "./AgentEditor";
import { STATUS_TONE, accountLabel, errMsg, permissionInfo, roleLabel } from "./constants";

type Template = RpcResult<"agents.templates">[number];

export function AgentsManager() {
  const agents = useAgents() ?? [];
  const accounts = useAccounts() ?? [];
  const settings = useSettings();
  const openSettings = useApp((s) => s.openSettings);

  const [editing, setEditing] = useState<{ id: ID | null; initial?: Partial<AgentProfile> } | null>(null);
  const [deleting, setDeleting] = useState<AgentProfile | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [query, setQuery] = useState("");

  const defaultAccountId = (settings as any)?.defaultAccountId as ID | null | undefined;
  const hasFallbackAccount = !!defaultAccountId || accounts.some((a) => a.status === "connected");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = [...agents].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    if (!q) return list;
    return list.filter((a) => [a.name, a.role, a.description, a.model ?? ""].some((s) => s.toLowerCase().includes(q)));
  }, [agents, query]);

  const orphanAgents = agents.filter((a) => a.enabled && (!a.accountId || !accounts.some((x) => x.id === a.accountId)));

  const updateSettings = async (patch: { defaultAgentId?: ID | null; defaultLeadAgentId?: ID | null }) => {
    try {
      await rpc("settings.update", patch);
      toast.success("Defaults updated");
    } catch (e) {
      toast.error("Could not update settings", { description: errMsg(e) });
    }
  };

  const toggleEnabled = async (a: AgentProfile, enabled: boolean) => {
    try {
      await rpc("agents.update", { id: a.id, patch: { enabled } });
    } catch (e) {
      toast.error("Could not update agent", { description: errMsg(e) });
    }
  };

  const duplicate = (a: AgentProfile) => {
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = a;
    setEditing({ id: null, initial: { ...rest, name: `${a.name} (copy)` } });
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      await rpc("agents.remove", { id: deleting.id });
      toast.success(`Deleted ${deleting.name}`);
      setDeleting(null);
    } catch (e) {
      toast.error("Could not delete agent", { description: errMsg(e) });
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 p-6">
      <div className="flex items-start gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Users className="h-4 w-4 text-accent" /> Agents
          </h2>
          <p className="mt-0.5 text-xs text-muted">Your team. Each agent has its own role, model/account, tools and permission level.</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button onClick={() => setTemplatesOpen(true)}>
            <LayoutTemplate className="h-3.5 w-3.5" /> Add from template
          </Button>
          <Button variant="primary" onClick={() => setEditing({ id: null })}>
            <Plus className="h-3.5 w-3.5" /> New agent
          </Button>
        </div>
      </div>

      {/* defaults */}
      <div className="grid grid-cols-2 gap-3 rounded-xl border border-line bg-panel p-4">
        <div>
          <Label hint="Answers in solo chats when no agent is picked">
            <span className="inline-flex items-center gap-1">
              <User className="h-3.5 w-3.5" /> Default solo agent
            </span>
          </Label>
          <Select
            className="w-full"
            value={settings?.defaultAgentId ?? ""}
            disabled={!settings}
            onChange={(e) => updateSettings({ defaultAgentId: e.target.value || null })}
          >
            <option value="">— First enabled agent —</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.enabled}>
                {a.avatar} {a.name} · {roleLabel(a.role)}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label hint="Plans and delegates work in new team chats">
            <span className="inline-flex items-center gap-1">
              <Crown className="h-3.5 w-3.5 text-warn" /> Default team lead
            </span>
          </Label>
          <Select
            className="w-full"
            value={settings?.defaultLeadAgentId ?? ""}
            disabled={!settings}
            onChange={(e) => updateSettings({ defaultLeadAgentId: e.target.value || null })}
          >
            <option value="">— First orchestrator —</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id} disabled={!a.enabled}>
                {a.avatar} {a.name} · {roleLabel(a.role)}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {!hasFallbackAccount && orphanAgents.length > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="flex-1">
            {orphanAgents.length} agent{orphanAgents.length > 1 ? "s have" : " has"} no account and there is no connected default account, so{" "}
            {orphanAgents.length > 1 ? "they" : "it"} cannot run: {orphanAgents.map((a) => a.name).join(", ")}.
          </div>
          <Button size="sm" onClick={() => openSettings("accounts")}>
            Connect an account
          </Button>
        </div>
      )}

      <div className="flex items-center gap-2">
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-faint" />
          <Input className="pl-7" placeholder="Filter agents…" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <span className="text-xs text-faint">
          {agents.filter((a) => a.enabled).length} enabled · {agents.length} total
        </span>
      </div>

      {agents.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line">
          <Empty icon={<Users className="h-8 w-8" />} title="No agents yet">
            Create an agent, or add a ready-made team from templates (orchestrator, coder, reviewer, tester…).
            <div className="mt-3 flex justify-center gap-2">
              <Button size="sm" onClick={() => setTemplatesOpen(true)}>
                Templates
              </Button>
              <Button size="sm" variant="primary" onClick={() => setEditing({ id: null })}>
                New agent
              </Button>
            </div>
          </Empty>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
          {filtered.map((a) => {
            const acc = a.accountId ? accounts.find((x) => x.id === a.accountId) : undefined;
            const perm = permissionInfo(a.permissionMode);
            const isDefault = settings?.defaultAgentId === a.id;
            const isLead = settings?.defaultLeadAgentId === a.id;
            const missingAccount = !!a.accountId && !acc;
            return (
              <div
                key={a.id}
                className={cn(
                  "group flex flex-col gap-2 rounded-xl border border-line bg-panel p-3 transition-colors hover:border-accent/40",
                  !a.enabled && "opacity-60",
                )}
              >
                <div className="flex items-start gap-2.5">
                  <AgentAvatar avatar={a.avatar} color={a.color} size={34} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold">{a.name}</span>
                      {isLead && <Crown className="h-3 w-3 shrink-0 text-warn" aria-label="Default lead" />}
                      {isDefault && <Badge tone="accent">default</Badge>}
                    </div>
                    <div className="text-[11px] text-muted">{roleLabel(a.role)}</div>
                  </div>
                  <Toggle checked={a.enabled} onChange={(v) => toggleEnabled(a, v)} />
                </div>
                <div className="line-clamp-2 min-h-[2.5em] text-[11.5px] text-muted">{a.description || <span className="text-faint">No description</span>}</div>
                <div className="flex flex-wrap items-center gap-1">
                  <Badge tone={perm.tone}>{perm.label}</Badge>
                  {acc ? (
                    <Badge tone={STATUS_TONE[acc.status]} className="max-w-[160px]">
                      <span className="truncate">{accountLabel(acc)}</span>
                    </Badge>
                  ) : missingAccount ? (
                    <Badge tone="err">account removed</Badge>
                  ) : (
                    <Badge tone={hasFallbackAccount ? "default" : "warn"}>{hasFallbackAccount ? "default account" : "no account"}</Badge>
                  )}
                  <Badge className="max-w-[140px] font-mono">
                    <span className="truncate">{a.model ?? "default model"}</span>
                  </Badge>
                  <Badge>{a.tools.includes("*") ? "all tools" : `${a.tools.length} tools`}</Badge>
                </div>
                <div className="mt-auto flex items-center gap-1 border-t border-line pt-2">
                  <Button size="sm" variant="ghost" onClick={() => setEditing({ id: a.id })}>
                    <Pencil className="h-3 w-3" /> Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => duplicate(a)}>
                    <Copy className="h-3 w-3" /> Duplicate
                  </Button>
                  <Button size="sm" variant="ghost" className="ml-auto hover:text-err" onClick={() => setDeleting(a)}>
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AgentEditor
        key={editing ? `${editing.id ?? "new"}-${editing.initial?.name ?? ""}` : "closed"}
        agentId={editing?.id ?? null}
        open={!!editing}
        initial={editing?.initial}
        onClose={() => setEditing(null)}
      />

      <TemplatePicker open={templatesOpen} onClose={() => setTemplatesOpen(false)} existing={agents} />

      <Modal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title="Delete agent"
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={deleteBusy} onClick={confirmDelete}>
              Delete
            </Button>
          </>
        }
      >
        {deleting && (
          <div className="flex items-start gap-3 text-sm">
            <AgentAvatar avatar={deleting.avatar} color={deleting.color} size={30} />
            <div>
              Delete <b>{deleting.name}</b>? It will be removed from all threads. Past messages stay in history.
              {(settings?.defaultAgentId === deleting.id || settings?.defaultLeadAgentId === deleting.id) && (
                <div className="mt-2 text-xs text-warn">This agent is currently a default; the default will be reset.</div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function TemplatePicker({ open, onClose, existing }: { open: boolean; onClose(): void; existing: AgentProfile[] }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSelected(new Set());
    rpc("agents.templates", {})
      .then(setTemplates)
      .catch((e) => {
        setTemplates([]);
        toast.error("Could not load templates", { description: errMsg(e) });
      });
  }, [open]);

  const existingNames = new Set(existing.map((a) => a.name.toLowerCase()));

  const add = async () => {
    if (!templates) return;
    setBusy(true);
    let ok = 0;
    for (const t of templates.filter((t) => selected.has(t.name))) {
      try {
        let name = t.name;
        let i = 2;
        while (existingNames.has(name.toLowerCase())) name = `${t.name} ${i++}`;
        existingNames.add(name.toLowerCase());
        await rpc("agents.create", { ...t, name });
        ok++;
      } catch (e) {
        toast.error(`Could not add ${t.name}`, { description: errMsg(e) });
      }
    }
    setBusy(false);
    if (ok) toast.success(`Added ${ok} agent${ok > 1 ? "s" : ""}`);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={640}
      title="Add agents from templates"
      footer={
        <>
          <Button size="sm" variant="ghost" className="mr-auto" onClick={() => setSelected(new Set(templates?.map((t) => t.name) ?? []))}>
            Select all
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={selected.size === 0} onClick={add}>
            Add {selected.size || ""}
          </Button>
        </>
      }
    >
      {templates === null ? (
        <div className="flex justify-center p-6">
          <Spinner />
        </div>
      ) : templates.length === 0 ? (
        <div className="text-sm text-muted">No templates available.</div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {templates.map((t) => {
            const on = selected.has(t.name);
            return (
              <button
                key={t.name}
                onClick={() =>
                  setSelected((s) => {
                    const n = new Set(s);
                    if (n.has(t.name)) n.delete(t.name);
                    else n.add(t.name);
                    return n;
                  })
                }
                className={cn("flex items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors", on ? "border-accent bg-accent/10" : "border-line bg-elev hover:bg-hover")}
              >
                <AgentAvatar avatar={t.avatar} color={t.color} size={30} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold">{t.name}</span>
                    {existingNames.has(t.name.toLowerCase()) && <Badge>exists</Badge>}
                  </div>
                  <div className="text-[10.5px] text-faint">
                    {roleLabel(t.role)} · {permissionInfo(t.permissionMode).label}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-[11px] text-muted">{t.description}</div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

export default AgentsManager;
