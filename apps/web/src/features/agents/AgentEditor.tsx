import { useEffect, useMemo, useState } from "react";
import type { AgentProfile, AgentRole, ID, PermissionMode, RpcResult } from "@hipide/shared";
import { Check, LayoutTemplate, Plus, ShieldCheck, Wrench, X } from "lucide-react";
import { AgentAvatar, Badge, Button, Input, Label, Modal, Select, Textarea, cn, toast } from "@/components/ui";
import { rpc } from "@/lib/rpc";
import { useAccounts, useAgent, useSettings } from "@/stores/data";
import {
  AVATARS,
  COLORS,
  KNOWN_TOOLS,
  PERMISSIONS,
  ROLES,
  STATUS_TONE,
  TOOL_DESCRIPTIONS,
  TOOL_GROUPS,
  accountLabel,
  errMsg,
} from "./constants";

type Template = RpcResult<"agents.templates">[number];

interface Form {
  name: string;
  avatar: string;
  color: string;
  role: AgentRole;
  description: string;
  systemPrompt: string;
  accountId: ID | null;
  model: string | null;
  tools: string[];
  permissionMode: PermissionMode;
  enabled: boolean;
}

const EMPTY: Form = {
  name: "",
  avatar: "🤖",
  color: COLORS[0],
  role: "coder",
  description: "",
  systemPrompt: "",
  accountId: null,
  model: null,
  tools: ["*"],
  permissionMode: "ask",
  enabled: true,
};

function fromAgent(a: AgentProfile): Form {
  return {
    name: a.name,
    avatar: a.avatar,
    color: a.color,
    role: a.role,
    description: a.description,
    systemPrompt: a.systemPrompt,
    accountId: a.accountId,
    model: a.model,
    tools: a.tools.length ? [...a.tools] : ["*"],
    permissionMode: a.permissionMode,
    enabled: a.enabled,
  };
}

export function AgentEditor({ agentId, open, onClose, initial }: { agentId: ID | null; open: boolean; onClose(): void; initial?: Partial<Form> }) {
  const agent = useAgent(agentId);
  const accounts = useAccounts() ?? [];
  const settings = useSettings();
  const [form, setForm] = useState<Form>(EMPTY);
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [toolDraft, setToolDraft] = useState("");
  const [avatarDraft, setAvatarDraft] = useState("");

  // reset form whenever the modal opens (or switches agent)
  useEffect(() => {
    if (!open) return;
    if (agentId && agent) setForm(fromAgent(agent));
    else if (!agentId) setForm({ ...EMPTY, ...initial });
    setShowTemplates(false);
    setToolDraft("");
    setAvatarDraft("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, agentId, agent?.id]);

  useEffect(() => {
    if (!open || agentId || templates) return;
    rpc("agents.templates", {})
      .then(setTemplates)
      .catch(() => setTemplates([]));
  }, [open, agentId, templates]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  const defaultAccount = useMemo(() => {
    const id = (settings as any)?.defaultAccountId as ID | undefined;
    return accounts.find((a) => a.id === id) ?? accounts.find((a) => a.status === "connected");
  }, [accounts, settings]);
  const selectedAccount = form.accountId ? accounts.find((a) => a.id === form.accountId) : defaultAccount;
  const models = selectedAccount?.models ?? [];

  const allTools = form.tools.includes("*");
  const extraTools = form.tools.filter((t) => t !== "*" && !KNOWN_TOOLS.has(t));

  const toggleTool = (t: string) =>
    setForm((f) => {
      const cur = f.tools.filter((x) => x !== "*");
      return { ...f, tools: cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t] };
    });
  const toggleGroup = (tools: string[]) =>
    setForm((f) => {
      const cur = f.tools.filter((x) => x !== "*");
      const allOn = tools.every((t) => cur.includes(t));
      return { ...f, tools: allOn ? cur.filter((x) => !tools.includes(x)) : Array.from(new Set([...cur, ...tools])) };
    });
  const addToolDraft = () => {
    const parts = toolDraft
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    setForm((f) => ({ ...f, tools: Array.from(new Set([...f.tools.filter((x) => x !== "*"), ...parts])) }));
    setToolDraft("");
  };

  const applyTemplate = (t: Template) => {
    setForm((f) => ({
      ...f,
      name: t.name,
      avatar: t.avatar,
      color: t.color,
      role: t.role,
      description: t.description,
      systemPrompt: t.systemPrompt,
      tools: t.tools.length ? [...t.tools] : ["*"],
      permissionMode: t.permissionMode,
      enabled: t.enabled ?? true,
    }));
    setShowTemplates(false);
  };

  const save = async () => {
    const name = form.name.trim();
    if (!name) {
      toast.error("Agent name is required");
      return;
    }
    if (!allTools && form.tools.length === 0) {
      toast.error("Select at least one tool, or choose “All tools”");
      return;
    }
    setSaving(true);
    const payload = { ...form, name, model: form.model?.trim() || null, avatar: form.avatar || name.slice(0, 2).toUpperCase() };
    try {
      if (agentId) {
        await rpc("agents.update", { id: agentId, patch: payload });
        toast.success(`Saved ${name}`);
      } else {
        await rpc("agents.create", payload);
        toast.success(`Created ${name}`);
      }
      onClose();
    } catch (e) {
      toast.error("Could not save agent", { description: errMsg(e) });
    } finally {
      setSaving(false);
    }
  };

  if (open && agentId && !agent) {
    return (
      <Modal open={open} onClose={onClose} title="Agent not found">
        <div className="text-sm text-muted">This agent no longer exists.</div>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={760}
      title={
        <div className="flex items-center gap-2">
          <AgentAvatar avatar={form.avatar || "?"} color={form.color} size={22} />
          <span>{agentId ? `Edit ${agent?.name ?? "agent"}` : "New agent"}</span>
          {!agentId && (
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setShowTemplates((v) => !v)}>
              <LayoutTemplate className="h-3.5 w-3.5" /> Start from template
            </Button>
          )}
        </div>
      }
      footer={
        <>
          <label className="mr-auto flex cursor-pointer items-center gap-2 text-xs text-muted">
            <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} /> Enabled
          </label>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} onClick={save}>
            {agentId ? "Save" : "Create agent"}
          </Button>
        </>
      }
    >
      {showTemplates && !agentId && (
        <div className="mb-4 rounded-lg border border-line bg-bg/40 p-2">
          <div className="mb-2 px-1 text-[11px] font-medium uppercase tracking-wide text-faint">Templates</div>
          {templates === null ? (
            <div className="p-2 text-xs text-muted">Loading…</div>
          ) : templates.length === 0 ? (
            <div className="p-2 text-xs text-muted">No templates available.</div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              {templates.map((t) => (
                <button
                  key={t.name}
                  onClick={() => applyTemplate(t)}
                  className="flex items-start gap-2 rounded-lg border border-line bg-elev p-2 text-left hover:border-accent/50 hover:bg-hover"
                >
                  <AgentAvatar avatar={t.avatar} color={t.color} size={26} />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-fg">{t.name}</div>
                    <div className="line-clamp-2 text-[11px] text-muted">{t.description}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-[1fr_1fr] gap-4">
        {/* identity */}
        <div className="space-y-3">
          <div>
            <Label>Name</Label>
            <Input autoFocus value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. Frontend Dev" />
          </div>
          <div>
            <Label>Avatar</Label>
            <div className="grid grid-cols-12 gap-0.5 rounded-lg border border-line bg-elev p-1">
              {AVATARS.map((a) => (
                <button
                  key={a}
                  onClick={() => set("avatar", a)}
                  className={cn("flex h-6 items-center justify-center rounded text-sm hover:bg-hover", form.avatar === a && "bg-accent/25 ring-1 ring-accent")}
                >
                  {a}
                </button>
              ))}
            </div>
            <div className="mt-1.5 flex items-center gap-1.5">
              <Input
                className="h-7 w-28 text-xs"
                placeholder="Custom / 2 letters"
                maxLength={4}
                value={avatarDraft}
                onChange={(e) => {
                  setAvatarDraft(e.target.value);
                  if (e.target.value.trim()) set("avatar", e.target.value.trim());
                }}
              />
              <div className="flex flex-wrap gap-1">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    title={c}
                    onClick={() => set("color", c)}
                    className={cn("h-5 w-5 rounded-full border-2 transition-transform hover:scale-110", form.color === c ? "border-fg" : "border-transparent")}
                    style={{ background: c }}
                  />
                ))}
                <input
                  type="color"
                  value={form.color}
                  onChange={(e) => set("color", e.target.value)}
                  className="h-5 w-5 cursor-pointer rounded-full border-0 bg-transparent p-0"
                  title="Custom colour"
                />
              </div>
            </div>
          </div>
          <div>
            <Label hint={ROLES.find((r) => r.value === form.role)?.hint}>Role</Label>
            <Select className="w-full" value={form.role} onChange={(e) => set("role", e.target.value as AgentRole)}>
              {ROLES.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label hint="Shown to teammates so the lead knows whom to delegate to">Description</Label>
            <Textarea rows={2} value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="What is this agent good at?" />
          </div>
        </div>

        {/* model */}
        <div className="space-y-3">
          <div>
            <Label hint={form.accountId ? undefined : defaultAccount ? `Default → ${accountLabel(defaultAccount)}` : "No connected account – add one in Settings › Accounts"}>
              Account
            </Label>
            <Select className="w-full" value={form.accountId ?? ""} onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value || null, model: null }))}>
              <option value="">Default account</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.status === "connected" ? "● " : a.status === "error" ? "✕ " : "○ "}
                  {accountLabel(a)} ({a.kind})
                </option>
              ))}
            </Select>
            {selectedAccount && (
              <div className="mt-1 flex items-center gap-1.5">
                <Badge tone={STATUS_TONE[selectedAccount.status]}>{selectedAccount.status}</Badge>
                {selectedAccount.statusMessage && <span className="truncate text-[11px] text-muted">{selectedAccount.statusMessage}</span>}
              </div>
            )}
          </div>
          <div>
            <Label hint="Pick from the list or type any model id">Model</Label>
            <Input
              list="agent-editor-models"
              value={form.model ?? ""}
              onChange={(e) => set("model", e.target.value || null)}
              placeholder={selectedAccount?.defaultModel ? `Default (${selectedAccount.defaultModel})` : models[0] ? `Default (${models[0].id})` : "Default model"}
            />
            <datalist id="agent-editor-models">
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </datalist>
            {models.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {models.slice(0, 8).map((m) => (
                  <button
                    key={m.id}
                    onClick={() => set("model", m.id)}
                    className={cn(
                      "rounded border px-1.5 py-0.5 text-[10.5px]",
                      form.model === m.id ? "border-accent bg-accent/15 text-accent" : "border-line text-muted hover:text-fg",
                    )}
                  >
                    {m.label || m.id}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <Label>
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="h-3.5 w-3.5" /> Permission mode
              </span>
            </Label>
            <div className="grid grid-cols-2 gap-1.5">
              {PERMISSIONS.map((p) => (
                <button
                  key={p.value}
                  onClick={() => set("permissionMode", p.value)}
                  className={cn(
                    "rounded-lg border p-2 text-left transition-colors",
                    form.permissionMode === p.value ? "border-accent bg-accent/10" : "border-line bg-elev hover:bg-hover",
                  )}
                >
                  <div className="flex items-center gap-1 text-xs font-semibold text-fg">
                    {form.permissionMode === p.value && <Check className="h-3 w-3 text-accent" />}
                    {p.label}
                  </div>
                  <div className="mt-0.5 text-[10.5px] leading-snug text-muted">{p.desc}</div>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* tools */}
      <div className="mt-4">
        <div className="mb-1.5 flex items-center gap-2">
          <Wrench className="h-3.5 w-3.5 text-muted" />
          <span className="text-xs font-medium">Tools</span>
          <div className="ml-auto flex gap-0.5 rounded-lg border border-line bg-elev p-0.5">
            <button
              onClick={() => set("tools", ["*"])}
              className={cn("h-6 rounded-md px-2.5 text-xs", allTools ? "bg-panel text-fg shadow" : "text-muted hover:text-fg")}
            >
              All tools
            </button>
            <button
              onClick={() => allTools && set("tools", TOOL_GROUPS.flatMap((g) => g.tools))}
              className={cn("h-6 rounded-md px-2.5 text-xs", !allTools ? "bg-panel text-fg shadow" : "text-muted hover:text-fg")}
            >
              Choose…
            </button>
          </div>
        </div>
        {allTools ? (
          <div className="rounded-lg border border-line bg-elev/50 px-3 py-2 text-[11px] text-muted">
            The agent can use every built-in, web, connector and MCP tool (subject to the permission mode).
          </div>
        ) : (
          <div className="space-y-2 rounded-lg border border-line bg-elev/40 p-2">
            <div className="grid grid-cols-2 gap-2">
              {TOOL_GROUPS.map((g) => {
                const on = g.tools.filter((t) => form.tools.includes(t)).length;
                return (
                  <div key={g.id} className="rounded-md border border-line bg-panel p-2">
                    <button onClick={() => toggleGroup(g.tools)} className="mb-1 flex w-full items-center gap-1.5 text-left text-[11px] font-semibold text-fg">
                      <Checkbox checked={on === g.tools.length} partial={on > 0 && on < g.tools.length} />
                      {g.label}
                      <span className="ml-auto font-normal text-faint">
                        {on}/{g.tools.length}
                      </span>
                    </button>
                    <div className="grid grid-cols-1 gap-0.5">
                      {g.tools.map((t) => (
                        <button key={t} onClick={() => toggleTool(t)} className="flex items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-hover" title={TOOL_DESCRIPTIONS[t]}>
                          <Checkbox checked={form.tools.includes(t)} />
                          <span className="font-mono text-[11px] text-fg">{t}</span>
                          <span className="truncate text-[10.5px] text-faint">{TOOL_DESCRIPTIONS[t]}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
              <div className="rounded-md border border-line bg-panel p-2">
                <div className="mb-1 text-[11px] font-semibold text-fg">MCP & custom patterns</div>
                <div className="flex gap-1">
                  <Input
                    className="h-7 font-mono text-[11px]"
                    placeholder="mcp__github__*"
                    value={toolDraft}
                    onChange={(e) => setToolDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addToolDraft();
                      }
                    }}
                  />
                  <Button size="icon" onClick={addToolDraft} title="Add">
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {extraTools.length === 0 && <span className="text-[10.5px] text-faint">e.g. mcp__hipide__*, mcp__&lt;server&gt;__&lt;tool&gt;</span>}
                  {extraTools.map((t) => (
                    <span key={t} className="inline-flex items-center gap-1 rounded border border-line bg-elev px-1.5 py-0.5 font-mono text-[10.5px]">
                      {t}
                      <button onClick={() => toggleTool(t)} className="text-faint hover:text-err">
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* system prompt */}
      <div className="mt-4">
        <Label hint="Instructions prepended to every run. Team context (teammates, tasks) is added automatically.">System prompt</Label>
        <Textarea
          rows={10}
          spellCheck={false}
          className="min-h-[180px] font-mono text-[12px] leading-relaxed"
          value={form.systemPrompt}
          onChange={(e) => set("systemPrompt", e.target.value)}
          placeholder="You are a senior TypeScript engineer…"
        />
        <div className="mt-0.5 text-right text-[10.5px] text-faint">{form.systemPrompt.length.toLocaleString()} chars</div>
      </div>
    </Modal>
  );
}

export function Toggle({ checked, onChange, disabled }: { checked: boolean; onChange(v: boolean): void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn("relative h-4 w-7 shrink-0 rounded-full transition-colors disabled:opacity-50", checked ? "bg-accent" : "bg-line")}
    >
      <span className={cn("absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all", checked ? "left-3.5" : "left-0.5")} />
    </button>
  );
}

function Checkbox({ checked, partial }: { checked: boolean; partial?: boolean }) {
  return (
    <span
      className={cn(
        "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border",
        checked ? "border-accent bg-accent text-white" : partial ? "border-accent bg-accent/30" : "border-line bg-elev",
      )}
    >
      {checked && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
      {!checked && partial && <span className="h-0.5 w-1.5 rounded bg-accent" />}
    </span>
  );
}

export default AgentEditor;
