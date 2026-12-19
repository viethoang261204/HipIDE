import { ModelIcon } from "@/components/AiIcon";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, KeyRound, Laptop, Plus, Trash2, UserRound, XCircle } from "lucide-react";
import type { LoginFlow, ProviderAccount, ProviderKind } from "@hipide/shared";
import { rpc, useEvent } from "@/lib/rpc";
import { Button, Input, Label, Modal, Spinner, cn, toast } from "@/components/ui";
import { CopyButton, PROVIDERS, ProviderLogo, SecretInput, StatusBadge, errMsg } from "./common";

type Step = "choose" | "subscription" | "login" | "apikey";

const SUB_KINDS: Array<{ kind: ProviderKind; plan: string; cli: string }> = [
  { kind: "claude-code", plan: "Claude Pro / Max", cli: "qua Claude Code (Agent SDK)" },
  { kind: "codex-cli", plan: "ChatGPT Plus / Pro / Team", cli: "qua Codex CLI" },
  { kind: "gemini-cli", plan: "Google account (Gemini)", cli: "qua Gemini CLI" },
];

const KEY_KINDS: ProviderKind[] = ["anthropic-api", "openai-compat", "gemini-api"];

export const OPENAI_PRESETS: Array<{ id: string; name: string; baseUrl: string; model?: string; noKey?: boolean }> = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1" },
  { id: "together", name: "Together", baseUrl: "https://api.together.xyz/v1" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  { id: "ollama", name: "Ollama (local)", baseUrl: "http://localhost:11434/v1", noKey: true },
  { id: "lmstudio", name: "LM Studio", baseUrl: "http://localhost:1234/v1", noKey: true },
  { id: "custom", name: "Custom / mua ngoài", baseUrl: "" },
];

export function AddAccountWizard({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [step, setStep] = useState<Step>("choose");
  const [subKind, setSubKind] = useState<ProviderKind>("claude-code");
  const [flow, setFlow] = useState<LoginFlow | null>(null);

  useEffect(() => {
    if (!open) {
      setStep("choose");
      setFlow(null);
    }
  }, [open]);

  const title =
    step === "choose" ? "Add account" : step === "subscription" ? "Dùng tài khoản của bạn" : step === "login" ? `Đăng nhập ${PROVIDERS[subKind].name}` : "Thêm API key";

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={600}
      title={
        <div className="flex items-center gap-2">
          {step !== "choose" && (
            <button className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg" onClick={() => setStep(step === "login" ? "subscription" : "choose")}>
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          {title}
        </div>
      }
    >
      {step === "choose" && (
        <div className="grid grid-cols-2 gap-3">
          <PathCard
            icon={<UserRound className="h-5 w-5" />}
            title="Dùng tài khoản của bạn (subscription)"
            desc="Đăng nhập Claude Pro/Max, ChatGPT hoặc Google. Dùng quota gói đăng ký, không tốn tiền API."
            tags={["Claude", "ChatGPT", "Gemini"]}
            onClick={() => setStep("subscription")}
          />
          <PathCard
            icon={<KeyRound className="h-5 w-5" />}
            title="API key"
            desc="Anthropic, Gemini hoặc bất kỳ API OpenAI-compatible nào: OpenAI, OpenRouter, DeepSeek, relay mua ngoài, Ollama…"
            tags={["Anthropic", "OpenAI-compat", "Gemini"]}
            onClick={() => setStep("apikey")}
          />
        </div>
      )}
      {step === "subscription" && (
        <SubscriptionStep
          kind={subKind}
          setKind={setSubKind}
          onFlow={(f) => {
            setFlow(f);
            setStep("login");
          }}
          onDone={onClose}
        />
      )}
      {step === "login" && flow && <LoginStep initial={flow} onDone={onClose} />}
      {step === "apikey" && <ApiKeyStep onDone={onClose} />}
    </Modal>
  );
}

function PathCard({ icon, title, desc, tags, onClick }: { icon: ReactNode; title: string; desc: string; tags: string[]; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="group flex flex-col items-start gap-2 rounded-xl bg-elev p-4 text-left transition-all hover:bg-hover"
    >
      <span className="bg-accent flex h-9 w-9 items-center justify-center rounded-lg text-on-accent">{icon}</span>
      <span className="text-[13px] font-semibold text-fg">{title}</span>
      <span className="text-xs leading-relaxed text-muted">{desc}</span>
      <span className="mt-auto flex flex-wrap gap-1 pt-1">
        {tags.map((t) => (
          <span key={t} className="rounded bg-panel px-1.5 py-0.5 text-[10px] text-faint">
            {t}
          </span>
        ))}
      </span>
    </button>
  );
}

function SubscriptionStep({ kind, setKind, onFlow, onDone }: { kind: ProviderKind; setKind: (k: ProviderKind) => void; onFlow: (f: LoginFlow) => void; onDone: () => void }) {
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<null | "login" | "existing">(null);
  const [result, setResult] = useState<ProviderAccount | null>(null);
  const effectiveLabel = label.trim() || PROVIDERS[kind].name;

  async function startLogin() {
    setBusy("login");
    try {
      const f = await rpc("accounts.login.start", { kind, label: effectiveLabel });
      onFlow(f);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function useExisting() {
    setBusy("existing");
    setResult(null);
    try {
      const acc = await rpc("accounts.create", { kind, authMode: "account", label: effectiveLabel, options: { configDir: "" } });
      let tested = acc;
      try {
        tested = await rpc("accounts.test", { id: acc.id });
      } catch (e) {
        tested = { ...acc, status: "error", statusMessage: errMsg(e) };
      }
      setResult(tested);
      if (tested.status === "connected") {
        toast.success(`Đã kết nối ${tested.label}`);
        onDone();
      }
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-2">
        {SUB_KINDS.map((s) => (
          <button
            key={s.kind}
            onClick={() => {
              setKind(s.kind);
              setResult(null);
            }}
            className={cn(
              "flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors",
              kind === s.kind ? "border-accent bg-accent/10" : "border-transparent bg-elev hover:bg-hover",
            )}
          >
            <ProviderLogo kind={s.kind} size={28} />
            <span className="text-[13px] font-semibold text-fg">{PROVIDERS[s.kind].name}</span>
            <span className="text-[11px] text-muted">{s.plan}</span>
            <span className="text-[10px] text-faint">{s.cli}</span>
          </button>
        ))}
      </div>

      <div>
        <Label hint="Phân biệt nhiều tài khoản cùng loại, ví dụ email của bạn">Tên hiển thị</Label>
        <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={`${PROVIDERS[kind].name} – abc@gmail.com`} />
      </div>

      <div className="space-y-2">
        <button
          onClick={startLogin}
          disabled={!!busy}
          className="flex w-full items-center gap-3 rounded-xl border border-accent/50 bg-accent/10 p-3 text-left transition-colors hover:bg-accent/20 disabled:opacity-60"
        >
          {busy === "login" ? <Spinner className="text-accent" /> : <ExternalLink className="h-4 w-4 text-accent" />}
          <div className="flex-1">
            <div className="text-[13px] font-semibold text-fg">Đăng nhập tài khoản mới</div>
            <div className="text-[11px] text-muted">Mở trang đăng nhập chính thức. Mỗi account có thư mục cấu hình riêng → dùng được nhiều tài khoản cùng lúc.</div>
          </div>
          <ChevronRight className="h-4 w-4 text-muted" />
        </button>
        <button
          onClick={useExisting}
          disabled={!!busy}
          className="flex w-full items-center gap-3 rounded-xl bg-elev p-3 text-left transition-colors hover:bg-hover disabled:opacity-60"
        >
          {busy === "existing" ? <Spinner className="text-muted" /> : <Laptop className="h-4 w-4 text-muted" />}
          <div className="flex-1">
            <div className="text-[13px] font-semibold text-fg">Dùng login có sẵn trên máy này</div>
            <div className="text-[11px] text-muted">
              Nếu bạn đã chạy <span className="font-mono">{kind === "claude-code" ? "claude" : kind === "codex-cli" ? "codex" : "gemini"}</span> và đăng nhập rồi, HipIDE sẽ dùng luôn phiên đó.
            </div>
          </div>
          <ChevronRight className="h-4 w-4 text-muted" />
        </button>
      </div>

      {result && result.status !== "connected" && (
        <div className="rounded-lg border border-err/30 bg-err/10 p-3 text-xs">
          <div className="mb-1 flex items-center gap-2 font-medium text-err">
            <XCircle className="h-4 w-4" /> Chưa kết nối được
          </div>
          <div className="text-muted">{result.statusMessage ?? "Không tìm thấy phiên đăng nhập."}</div>
          <div className="mt-2 text-faint">Account đã được tạo – bạn có thể đăng nhập CLI rồi bấm Test trong danh sách, hoặc dùng "Đăng nhập tài khoản mới".</div>
          <div className="mt-2 flex justify-end">
            <Button size="sm" onClick={onDone}>
              Đóng
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function LoginStep({ initial, onDone }: { initial: LoginFlow; onDone: () => void }) {
  const [flow, setFlow] = useState<LoginFlow>(initial);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const finished = useRef(false);

  const apply = (f: LoginFlow) => {
    if (f.loginId !== initial.loginId) return;
    setFlow(f);
  };

  useEvent("login.updated", apply);

  useEffect(() => {
    if (flow.status !== "pending") return;
    const t = setInterval(() => {
      rpc("accounts.login.status", { loginId: initial.loginId })
        .then(apply)
        .catch(() => {});
    }, 2000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow.status, initial.loginId]);

  useEffect(() => {
    if (flow.status === "success" && !finished.current) {
      finished.current = true;
      toast.success(flow.message || `Đã kết nối ${PROVIDERS[flow.kind].name}`);
      const t = setTimeout(onDone, 900);
      return () => clearTimeout(t);
    }
  }, [flow.status, flow.message, flow.kind, onDone]);

  async function submit() {
    if (!code.trim()) return;
    setSubmitting(true);
    try {
      apply(await rpc("accounts.login.submit", { loginId: flow.loginId, code: code.trim() }));
      setCode("");
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSubmitting(false);
    }
  }

  const expectsCode = flow.status === "pending" && !flow.code && (!!flow.url || /paste|dán|code|mã/i.test(flow.instructions));

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <ProviderLogo kind={flow.kind} size={36} />
        <div className="flex-1">
          <div className="text-[13px] font-semibold">{PROVIDERS[flow.kind].name}</div>
          <div className="flex items-center gap-1.5 text-xs">
            {flow.status === "pending" && (
              <>
                <Spinner className="h-3 w-3 text-accent" /> <span className="text-muted">Đang chờ đăng nhập…</span>
              </>
            )}
            {flow.status === "success" && (
              <>
                <CheckCircle2 className="h-3.5 w-3.5 text-ok" /> <span className="text-ok">Thành công</span>
              </>
            )}
            {flow.status === "error" && (
              <>
                <XCircle className="h-3.5 w-3.5 text-err" /> <span className="text-err">Lỗi</span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="whitespace-pre-wrap rounded-lg bg-elev p-3 text-xs leading-relaxed text-fg">{flow.instructions}</div>

      {flow.url && (
        <div className="space-y-1.5">
          <Button variant="primary" className="h-10 w-full text-sm" onClick={() => window.open(flow.url, "_blank", "noopener")}>
            <ExternalLink className="h-4 w-4" /> Open login page
          </Button>
          <div className="flex items-center gap-1 rounded-md bg-elev px-2 py-1">
            <span className="flex-1 truncate font-mono text-[11px] text-faint">{flow.url}</span>
            <CopyButton text={flow.url} />
          </div>
        </div>
      )}

      {flow.code && (
        <div className="rounded-xl border border-accent/40 bg-accent/5 p-3 text-center">
          <div className="mb-1 text-[11px] text-muted">Device code</div>
          <div className="flex items-center justify-center gap-2">
            <span className="select-all font-mono text-2xl font-bold tracking-[0.2em] text-fg">{flow.code}</span>
            <CopyButton text={flow.code} />
          </div>
        </div>
      )}

      {expectsCode && (
        <div>
          <Label hint="Nếu trang đăng nhập hiển thị một mã (authorization code), dán vào đây.">Paste code</Label>
          <div className="flex gap-2">
            <Input value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} placeholder="Dán mã từ trình duyệt…" className="font-mono" />
            <Button variant="primary" loading={submitting} disabled={!code.trim()} onClick={submit}>
              Submit
            </Button>
          </div>
        </div>
      )}

      {flow.message && flow.status !== "success" && (
        <div className={cn("rounded-lg p-2.5 text-xs", flow.status === "error" ? "border border-err/30 bg-err/10 text-err" : "bg-elev text-muted")}>{flow.message}</div>
      )}

      {flow.status === "error" && (
        <div className="flex justify-end">
          <Button onClick={onDone}>Đóng</Button>
        </div>
      )}
    </div>
  );
}

interface OptRow {
  key: string;
  value: string;
}

function ApiKeyStep({ onDone }: { onDone: () => void }) {
  const [kind, setKind] = useState<ProviderKind>("anthropic-api");
  const [preset, setPreset] = useState("openai");
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [opts, setOpts] = useState<OptRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ProviderAccount | null>(null);

  const presetInfo = OPENAI_PRESETS.find((p) => p.id === preset);
  const keyOptional = kind === "openai-compat" && !!presetInfo?.noKey;

  useEffect(() => {
    setCreated(null);
    if (kind === "openai-compat") {
      const p = OPENAI_PRESETS.find((x) => x.id === preset);
      setBaseUrl(p?.baseUrl ?? "");
    } else setBaseUrl("");
  }, [kind, preset]);

  const defaultLabel = kind === "openai-compat" ? (presetInfo?.id === "custom" ? "Custom API" : presetInfo?.name ?? "OpenAI-compatible") : PROVIDERS[kind].name;
  const canCreate = (keyOptional || apiKey.trim()) && (kind !== "openai-compat" || baseUrl.trim());

  async function create() {
    setBusy(true);
    try {
      const options: Record<string, string> = {};
      for (const o of opts) if (o.key.trim()) options[o.key.trim()] = o.value;
      if (kind === "openai-compat" && preset !== "custom") options.preset = preset;
      let acc: ProviderAccount;
      if (created) {
        acc = await rpc("accounts.update", {
          id: created.id,
          patch: { label: label.trim() || defaultLabel, apiKey: apiKey.trim() || undefined, baseUrl: baseUrl.trim() || undefined, options, defaultModel: model.trim() || undefined },
        });
      } else {
        acc = await rpc("accounts.create", {
          kind,
          authMode: "api-key",
          label: label.trim() || defaultLabel,
          apiKey: apiKey.trim() || undefined,
          baseUrl: baseUrl.trim() || undefined,
          options: Object.keys(options).length ? options : undefined,
          defaultModel: model.trim() || undefined,
        });
      }
      setCreated(acc);
      try {
        acc = await rpc("accounts.test", { id: acc.id });
      } catch (e) {
        acc = { ...acc, status: "error", statusMessage: errMsg(e) };
      }
      setCreated(acc);
      if (acc.status === "connected") toast.success(`Đã thêm ${acc.label} (${acc.models.length} models)`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3.5">
      <div className="grid grid-cols-3 gap-2">
        {KEY_KINDS.map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className={cn("flex items-center gap-2 rounded-xl border p-2.5 text-left transition-colors", kind === k ? "border-accent bg-accent/10" : "border-transparent bg-elev hover:bg-hover")}
          >
            <ProviderLogo kind={k} size={26} />
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-fg">{PROVIDERS[k].name}</div>
              <div className="truncate text-[10px] text-muted">{PROVIDERS[k].subtitle}</div>
            </div>
          </button>
        ))}
      </div>

      {kind === "openai-compat" && (
        <div>
          <Label hint="Chọn nhà cung cấp – base URL sẽ được điền sẵn. Mua API ngoài? Chọn Custom và dán URL của site đó.">Preset</Label>
          <div className="flex flex-wrap gap-1.5">
            {OPENAI_PRESETS.map((p) => (
              <button
                key={p.id}
                onClick={() => setPreset(p.id)}
                className={cn("inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors", preset === p.id ? "border-accent bg-accent/15 text-fg" : "border-transparent bg-elev text-muted hover:text-fg")}
              >
                <ModelIcon model={p.name} size={13} />
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Tên hiển thị</Label>
          <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder={defaultLabel} />
        </div>
        <div>
          <Label hint="Để trống = model đầu tiên">Default model</Label>
          <Input
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={kind === "anthropic-api" ? "claude-sonnet-4-5" : kind === "gemini-api" ? "gemini-2.5-pro" : presetInfo?.model ?? "model id"}
            className="font-mono"
          />
        </div>
      </div>

      <div>
        <Label hint={keyOptional ? "Không bắt buộc với server local" : "Được lưu mã hoá trên máy bạn, không bao giờ gửi về giao diện"}>API key</Label>
        <SecretInput value={apiKey} onChange={setApiKey} placeholder={kind === "anthropic-api" ? "sk-ant-…" : kind === "gemini-api" ? "AIza…" : "sk-…"} />
      </div>

      {(kind === "openai-compat" || kind === "anthropic-api") && (
        <div>
          <Label hint={kind === "anthropic-api" ? "Tuỳ chọn – chỉ điền khi dùng relay/proxy Anthropic-compatible" : "Endpoint OpenAI-compatible, thường kết thúc bằng /v1"}>Base URL</Label>
          <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={kind === "anthropic-api" ? "https://api.anthropic.com" : "https://…/v1"} className="font-mono" />
        </div>
      )}

      <div>
        <button className="flex items-center gap-1 text-xs text-muted hover:text-fg" onClick={() => setAdvanced((a) => !a)}>
          {advanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />} Advanced options
        </button>
        {advanced && (
          <div className="mt-2 space-y-1.5 rounded-lg bg-elev/50 p-2.5">
            <div className="text-[11px] text-faint">
              Key/value gửi cho provider. Ví dụ: {kind === "anthropic-api" ? <span className="font-mono">effort=high, maxTokens=32000</span> : <span className="font-mono">organization=org-…, header.X-Title=HipIDE</span>}
            </div>
            {opts.map((o, i) => (
              <div key={i} className="flex gap-1.5">
                <Input value={o.key} placeholder="key" className="h-7 w-40 font-mono text-xs" onChange={(e) => setOpts(opts.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} />
                <Input value={o.value} placeholder="value" className="h-7 flex-1 font-mono text-xs" onChange={(e) => setOpts(opts.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
                <Button size="icon" variant="ghost" onClick={() => setOpts(opts.filter((_, j) => j !== i))}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setOpts([...opts, { key: "", value: "" }])}>
                <Plus className="h-3.5 w-3.5" /> Add option
              </Button>
              {kind === "anthropic-api" && !opts.some((o) => o.key === "effort") && (
                <Button size="sm" variant="ghost" onClick={() => setOpts([...opts, { key: "effort", value: "high" }])}>
                  + effort
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      {created && (
        <div className={cn("rounded-lg border p-3 text-xs", created.status === "connected" ? "border-ok/30 bg-ok/10" : created.status === "error" ? "border-err/30 bg-err/10" : "border-line bg-elev")}>
          <div className="flex items-center gap-2">
            {busy ? <Spinner className="h-3.5 w-3.5" /> : <StatusBadge status={created.status} message={created.statusMessage} />}
            <span className="font-medium text-fg">{created.label}</span>
            {created.status === "connected" && <span className="text-muted">· {created.models.length} models</span>}
          </div>
          {created.statusMessage && created.status !== "connected" && <div className="mt-1.5 text-err">{created.statusMessage}</div>}
          {created.status === "connected" && created.models.length > 0 && (
            <div className="mt-1.5 line-clamp-2 font-mono text-[10px] text-faint">{created.models.slice(0, 12).map((m) => m.id).join(" · ")}</div>
          )}
        </div>
      )}

      <div className="flex justify-end gap-2 border-t border-line pt-3">
        {created ? (
          <>
            <Button variant="ghost" onClick={onDone}>
              {created.status === "connected" ? "Close" : "Lưu & đóng"}
            </Button>
            {created.status !== "connected" && (
              <Button variant="primary" loading={busy} onClick={create}>
                Update & test again
              </Button>
            )}
            {created.status === "connected" && (
              <Button variant="primary" onClick={onDone}>
                Done
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onDone}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy} disabled={!canCreate} onClick={create}>
              Add & test
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
