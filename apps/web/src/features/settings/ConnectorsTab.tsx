import { useEffect, useState, type ReactNode } from "react";
import { BookOpen, ChevronDown, ChevronRight, ExternalLink, Github, Link2, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import type { Connector, ResolvedLink } from "@hipide/shared";
import { rpc, useEvent } from "@/lib/rpc";
import { useConnectors } from "@/stores/data";
import { Badge, Button, Input, Label, Spinner, cn, toast } from "@/components/ui";
import { Card, CopyButton, SecretInput, Section, StatusBadge, confirmAction, errMsg } from "./common";
import { McpSection } from "./McpSection";

export function ConnectorsTab() {
  const connectors = useConnectors();
  return (
    <div>
      <GoogleSection connectors={connectors.filter((c) => c.kind === "google")} />
      <GithubSection connectors={connectors.filter((c) => c.kind === "github")} />
      <McpSection connectors={connectors.filter((c) => c.kind === "mcp")} />
      <LinkTester connectors={connectors} />
    </div>
  );
}

function GoogleLogo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

function ConnectorRow({ c, onReconnect, extra }: { c: Connector; onReconnect?: () => void; extra?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-fg">{c.email || c.label}</span>
          <StatusBadge status={c.status} message={c.statusMessage} />
          {!c.enabled && <Badge>disabled</Badge>}
        </div>
        <div className="truncate text-[11px] text-muted">
          {c.email && c.label !== c.email ? c.label : null}
          {c.scopes?.length ? <span className="text-faint"> {c.scopes.length} scopes</span> : null}
          {c.statusMessage && c.status !== "connected" && <span className="text-err"> · {c.statusMessage}</span>}
        </div>
      </div>
      {extra}
      {onReconnect && (
        <Button size="sm" variant="ghost" onClick={onReconnect} title="Re-connect">
          <RefreshCw className="h-3.5 w-3.5" /> Re-connect
        </Button>
      )}
      <Button
        size="icon"
        variant="ghost"
        disabled={busy}
        title="Remove"
        onClick={async () => {
          if (!confirmAction(`Xoá kết nối "${c.email || c.label}"?`)) return;
          setBusy(true);
          try {
            await rpc("connectors.remove", { id: c.id });
            toast.success("Đã xoá");
          } catch (e) {
            toast.error(errMsg(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Trash2 className="h-3.5 w-3.5 text-err" />
      </Button>
    </div>
  );
}

const GOOGLE_STEPS: Array<{ text: ReactNode; link?: string }> = [
  { text: "Mở Google Cloud Console và tạo (hoặc chọn) một project.", link: "https://console.cloud.google.com/projectcreate" },
  {
    text: (
      <>
        <b>APIs &amp; Services → Library</b>: bật <b>Google Drive API</b>, <b>Google Docs API</b>, <b>Google Sheets API</b>, <b>Google Slides API</b>.
      </>
    ),
    link: "https://console.cloud.google.com/apis/library",
  },
  {
    text: (
      <>
        <b>OAuth consent screen</b>: chọn <b>External</b>, điền tên app + email, thêm chính bạn (và các email Google muốn kết nối) vào <b>Test users</b>.
      </>
    ),
    link: "https://console.cloud.google.com/apis/credentials/consent",
  },
  {
    text: (
      <>
        <b>Credentials → Create credentials → OAuth client ID</b> → Application type: <b>Web application</b>.
      </>
    ),
    link: "https://console.cloud.google.com/apis/credentials",
  },
  {
    text: (
      <>
        Trong <b>Authorized redirect URIs</b> thêm đúng redirect URI hiển thị bên dưới.
      </>
    ),
  },
  { text: "Bấm Create, copy Client ID và Client secret, dán vào đây rồi Save." },
];

function GoogleSection({ connectors }: { connectors: Connector[] }) {
  const [cfg, setCfg] = useState<{ configured: boolean; redirectUri: string } | null>(null);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [showSetup, setShowSetup] = useState(false);
  const [guide, setGuide] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    rpc("connectors.google.config", {})
      .then((r) => {
        setCfg(r);
        if (!r.configured) {
          setShowSetup(true);
          setGuide(true);
        }
      })
      .catch((e) => toast.error(`Google config: ${errMsg(e)}`));
  }, []);

  // the OAuth callback finishes in another tab; the connector shows up via connector.updated
  useEvent("connector.updated", (c) => {
    if (c.kind === "google" && connecting && c.status === "connected") {
      setConnecting(false);
      toast.success(`Đã kết nối Google: ${c.email ?? c.label}`);
    }
  });

  async function save() {
    setSaving(true);
    try {
      const r = await rpc("connectors.google.config", { clientId: clientId.trim(), clientSecret: secret.trim() });
      setCfg(r);
      if (r.configured) {
        toast.success("Đã lưu OAuth client");
        setShowSetup(false);
        setClientId("");
        setSecret("");
      }
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function connect() {
    try {
      const { url } = await rpc("connectors.google.start", {});
      setConnecting(true);
      window.open(url, "_blank", "noopener");
    } catch (e) {
      toast.error(errMsg(e));
    }
  }

  return (
    <Section
      icon={<GoogleLogo />}
      title="Google (Drive, Docs, Sheets, Slides)"
      description="Mỗi tài khoản Google được kết nối cho phép agent đọc mọi link Drive/Docs/Sheets/Slides mà tài khoản đó mở được. Khi bạn dán link, HipIDE lần lượt thử tất cả tài khoản cho tới khi có quyền truy cập."
      actions={
        <Button variant="primary" onClick={connect} disabled={!cfg?.configured}>
          <Plus className="h-3.5 w-3.5" /> Connect Google account
        </Button>
      }
    >
      <Card className="mb-2.5 overflow-hidden">
        <div className="flex items-center gap-2 px-3 py-2.5">
          <span className="text-xs font-medium text-fg">OAuth client</span>
          {cfg === null ? <Spinner className="h-3 w-3 text-muted" /> : cfg.configured ? <Badge tone="ok">configured</Badge> : <Badge tone="warn">chưa cấu hình</Badge>}
          <span className="flex-1" />
          <Button size="sm" variant="ghost" onClick={() => setShowSetup((s) => !s)}>
            {showSetup ? "Ẩn" : cfg?.configured ? "Đổi client" : "Thiết lập"}
          </Button>
        </div>
        {showSetup && (
          <div className="space-y-3 border-t border-line px-3 py-3">
            {cfg && (
              <div>
                <Label hint="Thêm URI này vào Authorized redirect URIs của OAuth client">Redirect URI</Label>
                <div className="flex items-center gap-1 rounded-lg border border-line bg-elev px-2.5 py-1.5">
                  <span className="flex-1 select-all truncate font-mono text-xs text-fg">{cfg.redirectUri}</span>
                  <CopyButton text={cfg.redirectUri} label="Copy" />
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>Client ID</Label>
                <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="xxxx.apps.googleusercontent.com" className="font-mono" />
              </div>
              <div>
                <Label>Client secret</Label>
                <SecretInput value={secret} onChange={setSecret} placeholder="GOCSPX-…" />
              </div>
            </div>
            <div className="flex items-center justify-between">
              <button className="flex items-center gap-1 text-xs text-accent hover:underline" onClick={() => setGuide((g) => !g)}>
                <BookOpen className="h-3.5 w-3.5" /> Hướng dẫn từng bước {guide ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              </button>
              <Button variant="primary" size="sm" loading={saving} disabled={!clientId.trim() || !secret.trim()} onClick={save}>
                Save
              </Button>
            </div>
            {guide && (
              <ol className="space-y-2 rounded-lg bg-elev p-3">
                {GOOGLE_STEPS.map((s, i) => (
                  <li key={i} className="flex gap-2.5 text-xs leading-relaxed text-muted">
                    <span className="gradient-accent flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white">{i + 1}</span>
                    <span className="flex-1">
                      {s.text}{" "}
                      {s.link && (
                        <a href={s.link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-accent hover:underline">
                          mở <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                      {i === 4 && cfg && (
                        <span className="mt-1 flex items-center gap-1 font-mono text-[11px] text-fg">
                          {cfg.redirectUri} <CopyButton text={cfg.redirectUri} />
                        </span>
                      )}
                    </span>
                  </li>
                ))}
                <li className="pl-7 text-[11px] text-faint">Lưu ý: app ở chế độ Testing chỉ cho phép các email trong danh sách Test users đăng nhập.</li>
              </ol>
            )}
          </div>
        )}
      </Card>

      {connecting && (
        <div className="mb-2.5 flex items-center gap-2 rounded-lg border border-accent/30 bg-accent/5 px-3 py-2 text-xs text-muted">
          <Spinner className="h-3 w-3 text-accent" /> Đang chờ bạn hoàn tất đăng nhập Google trong tab mới…
          <span className="flex-1" />
          <button className="text-faint hover:text-fg" onClick={() => setConnecting(false)}>
            huỷ
          </button>
        </div>
      )}

      <Card>
        {connectors.length === 0 ? (
          <div className="px-3 py-5 text-center text-xs text-muted">Chưa có tài khoản Google nào. {cfg?.configured ? 'Bấm "Connect Google account".' : "Thiết lập OAuth client trước."}</div>
        ) : (
          connectors.map((c) => <ConnectorRow key={c.id} c={c} onReconnect={connect} />)
        )}
      </Card>
    </Section>
  );
}

function GithubSection({ connectors }: { connectors: Connector[] }) {
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);

  async function add() {
    setBusy(true);
    try {
      const c = await rpc("connectors.github.add", { token: token.trim(), label: label.trim() || undefined });
      toast.success(`Đã kết nối GitHub${c.email ? `: ${c.email}` : ""}`);
      setToken("");
      setLabel("");
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section
      icon={<Github className="h-4 w-4" />}
      title="GitHub"
      description={
        <>
          Cho phép agent đọc repo, file, issue và PR qua link GitHub (kể cả repo private). Dùng{" "}
          <a className="text-accent hover:underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">
            fine-grained personal access token
          </a>{" "}
          với quyền Contents / Issues / Pull requests: Read.
        </>
      }
    >
      <Card>
        {connectors.map((c) => (
          <ConnectorRow key={c.id} c={c} />
        ))}
        <div className="flex items-end gap-2 px-3 py-2.5">
          <div className="w-44">
            <Label>Label</Label>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="GitHub" />
          </div>
          <div className="flex-1">
            <Label>Token</Label>
            <SecretInput value={token} onChange={setToken} placeholder="github_pat_…" />
          </div>
          <Button variant="primary" loading={busy} disabled={!token.trim()} onClick={add}>
            <Plus className="h-3.5 w-3.5" /> Add
          </Button>
        </div>
      </Card>
    </Section>
  );
}

function LinkTester({ connectors }: { connectors: Connector[] }) {
  const [url, setUrl] = useState("");
  const [prefer, setPrefer] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<ResolvedLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const usable = connectors.filter((c) => c.kind === "google" || c.kind === "github");

  async function resolve() {
    const u = url.trim();
    if (!u) return;
    setBusy(true);
    setRes(null);
    setError(null);
    try {
      setRes(await rpc("links.resolve", { url: u, preferConnectorId: prefer || undefined }));
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  const via = res ? [res.via.method, res.via.email].filter(Boolean).join(":") : "";

  return (
    <Section icon={<Link2 className="h-4 w-4" />} title="Test a link" description="Dán bất kỳ link nào (Google Docs/Sheets/Drive, GitHub, trang web) để xem agent sẽ đọc được gì.">
      <Card className="p-3">
        <div className="flex gap-2">
          <Input value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === "Enter" && resolve()} placeholder="https://docs.google.com/document/d/…" className="flex-1 font-mono" />
          {usable.length > 0 && (
            <select value={prefer} onChange={(e) => setPrefer(e.target.value)} className="h-8 max-w-48 rounded-lg border border-line bg-elev px-2 text-xs text-fg outline-none">
              <option value="">Auto (thử tất cả)</option>
              {usable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.kind}: {c.email || c.label}
                </option>
              ))}
            </select>
          )}
          <Button variant="primary" loading={busy} disabled={!url.trim()} onClick={resolve}>
            <Search className="h-3.5 w-3.5" /> Resolve
          </Button>
        </div>
        {error && <div className="mt-3 rounded-lg border border-err/30 bg-err/10 p-2.5 text-xs text-err">{error}</div>}
        {res && (
          <div className="mt-3 overflow-hidden rounded-lg border border-line">
            <div className="flex items-center gap-2 border-b border-line bg-elev px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{res.title || res.url}</span>
              <Badge tone="accent">via {via}</Badge>
              <Badge>{res.mime}</Badge>
              <Badge>{res.content.length.toLocaleString()} chars{res.truncated ? " (truncated)" : ""}</Badge>
            </div>
            <pre className={cn("max-h-80 overflow-auto whitespace-pre-wrap break-words bg-bg p-3 font-mono text-[11px] leading-relaxed text-muted")}>
              {res.content.slice(0, 2000)}
              {res.content.length > 2000 && <span className="text-faint">{"\n"}… ({(res.content.length - 2000).toLocaleString()} chars more)</span>}
            </pre>
          </div>
        )}
      </Card>
    </Section>
  );
}
