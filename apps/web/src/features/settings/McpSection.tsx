import { useState } from "react";
import { Braces, ChevronDown, ChevronRight, Plug, Plus, Trash2, Zap } from "lucide-react";
import type { Connector } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { Badge, Button, Input, Label, Modal, Tabs, Textarea, cn, toast } from "@/components/ui";
import { Card, Section, StatusBadge, Switch, confirmAction, errMsg, parseKv } from "./common";

type Transport = "stdio" | "http";

interface McpForm {
  label: string;
  transport: Transport;
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
}

const EMPTY: McpForm = { label: "", transport: "stdio", command: "npx", args: "", env: "", url: "", headers: "" };

const PRESETS: Array<{ id: string; name: string; desc: string; form: Partial<McpForm> }> = [
  {
    id: "filesystem",
    name: "Filesystem",
    desc: "Đọc/ghi file trong thư mục cho phép",
    form: { label: "filesystem", command: "npx", args: "-y\n@modelcontextprotocol/server-filesystem\nD:/path/to/allowed/dir" },
  },
  { id: "fetch", name: "Fetch", desc: "Tải trang web → markdown", form: { label: "fetch", command: "uvx", args: "mcp-server-fetch" } },
  { id: "memory", name: "Memory", desc: "Knowledge graph bền vững", form: { label: "memory", command: "npx", args: "-y\n@modelcontextprotocol/server-memory" } },
  { id: "playwright", name: "Playwright", desc: "Điều khiển trình duyệt", form: { label: "playwright", command: "npx", args: "-y\n@playwright/mcp@latest" } },
  { id: "puppeteer", name: "Puppeteer", desc: "Trình duyệt headless", form: { label: "puppeteer", command: "npx", args: "-y\n@modelcontextprotocol/server-puppeteer" } },
  {
    id: "context7",
    name: "Context7 (HTTP)",
    desc: "Tài liệu thư viện cập nhật",
    form: { label: "context7", transport: "http", url: "https://mcp.context7.com/mcp" },
  },
];

function formToConfig(f: McpForm): Record<string, unknown> {
  if (f.transport === "http") {
    const headers: Record<string, string> = {};
    for (const raw of f.headers.split(/\r?\n/)) {
      const line = raw.trim();
      const i = line.search(/[:=]/);
      if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return { transport: "http", url: f.url.trim(), headers };
  }
  return {
    transport: "stdio",
    command: f.command.trim(),
    args: f.args
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
    env: parseKv(f.env),
  };
}

/** accepts {"mcpServers":{...}}, {"servers":{...}} (VS Code), a map of servers, or a single server object */
function parseMcpJson(text: string): Array<{ label: string; config: Record<string, unknown> }> {
  const raw = JSON.parse(text) as Record<string, any>;
  let servers: Record<string, any>;
  if (raw.mcpServers && typeof raw.mcpServers === "object") servers = raw.mcpServers;
  else if (raw.servers && typeof raw.servers === "object") servers = raw.servers;
  else if (raw.command || raw.url) servers = { [raw.name ?? "mcp-server"]: raw };
  else servers = raw;
  const out: Array<{ label: string; config: Record<string, unknown> }> = [];
  for (const [name, s] of Object.entries(servers)) {
    if (!s || typeof s !== "object") continue;
    if (s.url || s.type === "http" || s.type === "sse" || s.type === "streamable-http") {
      if (!s.url) throw new Error(`"${name}": thiếu url`);
      out.push({ label: name, config: { transport: "http", url: String(s.url), headers: s.headers ?? {} } });
    } else if (s.command) {
      out.push({
        label: name,
        config: { transport: "stdio", command: String(s.command), args: Array.isArray(s.args) ? s.args.map(String) : [], env: s.env ?? {} },
      });
    } else throw new Error(`"${name}": cần "command" (stdio) hoặc "url" (http)`);
  }
  if (!out.length) throw new Error("Không tìm thấy server nào trong JSON");
  return out;
}

export function McpSection({ connectors }: { connectors: Connector[] }) {
  const [adding, setAdding] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [form, setForm] = useState<McpForm>(EMPTY);

  const openWith = (p?: Partial<McpForm>) => {
    setForm({ ...EMPTY, ...p });
    setAdding(true);
  };

  return (
    <Section
      icon={<Plug className="h-4 w-4" />}
      title="MCP servers"
      description="Thêm bất kỳ MCP server nào (stdio hoặc HTTP). Tools của server xuất hiện cho agent dưới dạng mcp__<server>__<tool>."
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={() => setJsonOpen(true)}>
            <Braces className="h-3.5 w-3.5" /> Paste JSON
          </Button>
          <Button size="sm" onClick={() => openWith()}>
            <Plus className="h-3.5 w-3.5" /> Add server
          </Button>
        </>
      }
    >
      <div className="mb-2.5 flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            onClick={() => openWith(p.form)}
            title={p.desc}
            className="flex items-center gap-1.5 rounded-lg border border-line bg-elev px-2.5 py-1.5 text-xs text-muted transition-colors hover:border-accent/50 hover:text-fg"
          >
            <Plus className="h-3 w-3" />
            {p.name}
          </button>
        ))}
      </div>

      {adding && <McpFormCard form={form} setForm={setForm} onClose={() => setAdding(false)} />}

      <Card>
        {connectors.length === 0 ? (
          <div className="px-3 py-5 text-center text-xs text-muted">Chưa có MCP server nào.</div>
        ) : (
          connectors.map((c) => <McpRow key={c.id} c={c} />)
        )}
      </Card>

      <PasteJsonModal open={jsonOpen} onClose={() => setJsonOpen(false)} />
    </Section>
  );
}

function McpFormCard({ form, setForm, onClose }: { form: McpForm; setForm: (f: McpForm) => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<McpForm>) => setForm({ ...form, ...p });
  const valid = form.label.trim() && (form.transport === "http" ? /^https?:\/\//.test(form.url.trim()) : form.command.trim());

  async function add() {
    setBusy(true);
    try {
      const c = await rpc("connectors.mcp.add", { label: form.label.trim(), config: formToConfig(form) });
      let tested = c;
      try {
        tested = await rpc("connectors.mcp.test", { id: c.id });
      } catch (e) {
        toast.error(`${c.label}: ${errMsg(e)}`);
      }
      if (tested.status === "connected") toast.success(`${tested.label}: ${tested.tools?.length ?? 0} tools`);
      else if (tested.statusMessage) toast.error(`${tested.label}: ${tested.statusMessage}`);
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mb-2.5 space-y-3 p-3">
      <div className="flex items-end gap-3">
        <div className="flex-1">
          <Label hint="Dùng làm tên server trong tool name">Name</Label>
          <Input value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="my-server" autoFocus />
        </div>
        <Tabs<Transport>
          value={form.transport}
          onChange={(t) => set({ transport: t })}
          items={[
            { value: "stdio", label: "stdio" },
            { value: "http", label: "HTTP" },
          ]}
          className="mb-0.5"
        />
      </div>
      {form.transport === "stdio" ? (
        <>
          <div>
            <Label>Command</Label>
            <Input value={form.command} onChange={(e) => set({ command: e.target.value })} placeholder="npx / uvx / node / python / C:/path/server.exe" className="font-mono" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label hint="Mỗi dòng một argument">Args</Label>
              <Textarea rows={4} value={form.args} onChange={(e) => set({ args: e.target.value })} placeholder={"-y\n@scope/server-name"} className="font-mono text-xs" />
            </div>
            <div>
              <Label hint="KEY=VALUE, mỗi dòng một biến">Env</Label>
              <Textarea rows={4} value={form.env} onChange={(e) => set({ env: e.target.value })} placeholder={"API_KEY=…"} className="font-mono text-xs" />
            </div>
          </div>
        </>
      ) : (
        <>
          <div>
            <Label>URL</Label>
            <Input value={form.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://example.com/mcp" className="font-mono" />
          </div>
          <div>
            <Label hint="Header: value hoặc Header=value, mỗi dòng một header">Headers</Label>
            <Textarea rows={3} value={form.headers} onChange={(e) => set({ headers: e.target.value })} placeholder={"Authorization: Bearer …"} className="font-mono text-xs" />
          </div>
        </>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" loading={busy} disabled={!valid} onClick={add}>
          Add & test
        </Button>
      </div>
    </Card>
  );
}

function McpRow({ c }: { c: Connector }) {
  const [busy, setBusy] = useState<null | "test" | "toggle" | "remove">(null);
  const [open, setOpen] = useState(false);
  const cfg = (c.config ?? {}) as Record<string, any>;
  const transport: string = cfg.transport ?? (cfg.url ? "http" : "stdio");
  const summary = transport === "http" ? String(cfg.url ?? "") : [cfg.command, ...(Array.isArray(cfg.args) ? cfg.args : [])].filter(Boolean).join(" ");
  const tools = c.tools ?? [];

  async function act(kind: NonNullable<typeof busy>, fn: () => Promise<unknown>) {
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={cn("border-b border-line px-3 py-2.5 last:border-b-0", !c.enabled && "opacity-60")}>
      <div className="flex items-center gap-2.5">
        <button className="text-muted hover:text-fg" onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[13px] font-medium text-fg">{c.label}</span>
            <Badge>{transport}</Badge>
            <StatusBadge status={c.status} message={c.statusMessage} />
            {tools.length > 0 && <span className="text-[11px] text-faint">{tools.length} tools</span>}
          </div>
          <div className="truncate font-mono text-[11px] text-faint">{summary}</div>
        </div>
        <Button size="sm" variant="ghost" loading={busy === "test"} onClick={() => act("test", () => rpc("connectors.mcp.test", { id: c.id }))}>
          <Zap className="h-3.5 w-3.5" /> Test
        </Button>
        <Switch checked={c.enabled} disabled={busy === "toggle"} onChange={(v) => act("toggle", () => rpc("connectors.update", { id: c.id, patch: { enabled: v } }))} />
        <Button
          size="icon"
          variant="ghost"
          disabled={busy === "remove"}
          onClick={() => confirmAction(`Xoá MCP server "${c.label}"?`) && act("remove", () => rpc("connectors.remove", { id: c.id }))}
        >
          <Trash2 className="h-3.5 w-3.5 text-err" />
        </Button>
      </div>
      {c.status === "error" && c.statusMessage && <div className="mt-1 pl-6 text-[11px] text-err">{c.statusMessage}</div>}
      {tools.length > 0 && (
        <div className={cn("mt-1.5 flex flex-wrap gap-1 pl-6", !open && "max-h-[22px] overflow-hidden")}>
          {tools.map((t) => (
            <span key={t} className="rounded bg-elev px-1.5 py-0.5 font-mono text-[10px] text-muted">
              {t}
            </span>
          ))}
        </div>
      )}
      {open && (
        <div className="mt-2 pl-6">
          <pre className="max-h-40 overflow-auto rounded bg-elev p-2 font-mono text-[10px] text-faint">
            {JSON.stringify({ ...cfg, env: cfg.env ? Object.fromEntries(Object.keys(cfg.env).map((k) => [k, "••••"])) : undefined, headers: cfg.headers ? Object.fromEntries(Object.keys(cfg.headers).map((k) => [k, "••••"])) : undefined }, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

function PasteJsonModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function importAll() {
    setError(null);
    let items: ReturnType<typeof parseMcpJson>;
    try {
      items = parseMcpJson(text);
    } catch (e) {
      setError(errMsg(e));
      return;
    }
    setBusy(true);
    let ok = 0;
    const failed: string[] = [];
    for (const it of items) {
      try {
        const c = await rpc("connectors.mcp.add", it);
        ok++;
        rpc("connectors.mcp.test", { id: c.id }).catch(() => {});
      } catch (e) {
        failed.push(`${it.label}: ${errMsg(e)}`);
      }
    }
    setBusy(false);
    if (ok) toast.success(`Đã import ${ok} MCP server`);
    if (failed.length) setError(failed.join("\n"));
    else {
      setText("");
      onClose();
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={600}
      title="Import MCP servers từ JSON"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!text.trim()} onClick={importAll}>
            Import
          </Button>
        </>
      }
    >
      <p className="mb-2 text-xs text-muted">
        Dán cấu hình kiểu <span className="font-mono">claude_desktop_config.json</span> / <span className="font-mono">.mcp.json</span> / VS Code <span className="font-mono">mcp.json</span>.
      </p>
      <Textarea
        rows={14}
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
        className="font-mono text-xs"
        placeholder={`{\n  "mcpServers": {\n    "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },\n    "remote": { "type": "http", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } }\n  }\n}`}
      />
      {error && <pre className="mt-2 whitespace-pre-wrap rounded-lg border border-err/30 bg-err/10 p-2 text-xs text-err">{error}</pre>}
    </Modal>
  );
}
