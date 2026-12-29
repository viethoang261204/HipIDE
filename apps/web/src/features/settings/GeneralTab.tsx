import { useEffect, useState, type ReactNode } from "react";
import { Folder, Keyboard, Monitor, Moon, Sun } from "lucide-react";
import type { Settings } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { askPermission } from "@/lib/notify";
import { useAgents, useSettings } from "@/stores/data";
import { Select, Spinner, cn, toast } from "@/components/ui";
import { Card, CopyButton, Section, errMsg } from "./common";

type SysInfo = { version: string; dataDir: string; platform: string; cwd: string };

function applyTheme(theme: Settings["theme"]) {
  const light = theme === "light" || (theme === "system" && window.matchMedia?.("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("light", !!light);
}

async function update(patch: Partial<Settings>) {
  try {
    await rpc("settings.update", patch);
  } catch (e) {
    toast.error(errMsg(e));
  }
}

const SHORTCUTS: Array<[string, string]> = [
  ["Ctrl/⌘ K", "Command palette"],
  ["Ctrl/⌘ P", "Mở nhanh file"],
  ["Ctrl/⌘ N", "Thread mới"],
  ["Ctrl/⌘ B", "Ẩn/hiện sidebar"],
  ["Ctrl/⌘ J", "Ẩn/hiện terminal"],
  ["Ctrl/⌘ Shift E", "Explorer"],
  ["Ctrl/⌘ Shift G", "Source control"],
  ["Ctrl/⌘ Alt B", "Chat bên cạnh editor"],
  ["Ctrl/⌘ ,", "Settings"],
  ["Shift Tab", "Đổi mode của chat"],
  ["1 2 3", "Trả lời khi agent hỏi"],
  ["Ctrl/⌘ S", "Lưu file"],
  ["Enter", "Gửi tin nhắn"],
  ["Shift Enter", "Xuống dòng"],
  ["@", "Mention agent / file"],
  ["Esc", "Dừng agent, đóng hộp thoại"],
];

export function GeneralTab() {
  const settings = useSettings();
  const agents = useAgents();
  const [info, setInfo] = useState<SysInfo | null>(null);
  const [parallel, setParallel] = useState<number | null>(null);

  useEffect(() => {
    rpc("system.info", {}).then(setInfo).catch(() => {});
  }, []);

  useEffect(() => {
    if (settings) setParallel(settings.maxParallelRuns);
  }, [settings?.maxParallelRuns]);

  if (!settings) {
    return (
      <div className="flex h-40 items-center justify-center">
        <Spinner className="text-muted" />
      </div>
    );
  }

  const enabled = agents.filter((a) => a.enabled);

  return (
    <div>
      <Section title="Appearance">
        <Card className="divide-y divide-line">
          <Row label="Theme" hint="Giao diện sáng / tối">
            <div className="flex gap-1 rounded-lg bg-elev p-0.5">
              {(
                [
                  ["dark", "Dark", <Moon key="d" className="h-3.5 w-3.5" />],
                  ["light", "Light", <Sun key="l" className="h-3.5 w-3.5" />],
                  ["system", "System", <Monitor key="s" className="h-3.5 w-3.5" />],
                ] as const
              ).map(([v, l, icon]) => (
                <button
                  key={v}
                  onClick={() => {
                    applyTheme(v);
                    update({ theme: v });
                  }}
                  className={cn("flex h-6 items-center gap-1.5 rounded-md px-2.5 text-xs", settings.theme === v ? "bg-panel text-fg shadow" : "text-muted hover:text-fg")}
                >
                  {icon}
                  {l}
                </button>
              ))}
            </div>
          </Row>
          <Row label="Language" hint="Ngôn ngữ giao diện">
            <Select value={settings.locale} onChange={(e) => update({ locale: e.target.value as Settings["locale"] })} className="w-40">
              <option value="vi">Tiếng Việt</option>
              <option value="en">English</option>
            </Select>
          </Row>
        </Card>
      </Section>

      <Section title="Notifications">
        <Card className="divide-y divide-line">
          <Row label="Thông báo khi HipIDE chạy nền" hint="Khi agent làm xong, gặp lỗi hoặc cần bạn duyệt">
            <Toggle
              label="Thông báo"
              on={settings.notifications !== false}
              onChange={async (on) => {
                if (on && !(await askPermission())) toast.warning("Trình duyệt đang chặn thông báo của trang này");
                void update({ notifications: on });
              }}
            />
          </Row>
          <Row label="Âm thanh" hint="Phát tiếng thông báo của Windows">
            <Toggle label="Âm thanh" on={settings.notificationSound !== false} onChange={(on) => void update({ notificationSound: on })} />
          </Row>
        </Card>
      </Section>

      <Section title="Agents">
        <Card className="divide-y divide-line">
          <Row label="Max parallel agent runs" hint="Số agent chạy đồng thời tối đa trên toàn bộ HipIDE (1–50). Nhiều hơn = nhanh hơn nhưng tốn quota hơn.">
            <div className="flex w-64 items-center gap-3">
              <input
                type="range"
                min={1}
                max={50}
                value={parallel ?? settings.maxParallelRuns}
                onChange={(e) => setParallel(Number(e.target.value))}
                onMouseUp={() => parallel != null && parallel !== settings.maxParallelRuns && update({ maxParallelRuns: parallel })}
                onKeyUp={() => parallel != null && parallel !== settings.maxParallelRuns && update({ maxParallelRuns: parallel })}
                onTouchEnd={() => parallel != null && parallel !== settings.maxParallelRuns && update({ maxParallelRuns: parallel })}
                className="flex-1 accent-[var(--color-accent)]"
              />
              <span className="w-8 rounded-md bg-elev py-0.5 text-center font-mono text-xs text-fg">{parallel ?? settings.maxParallelRuns}</span>
            </div>
          </Row>
          <Row label="Default solo agent" hint="Agent trả lời trong thread solo mới">
            <Select value={settings.defaultAgentId ?? ""} onChange={(e) => update({ defaultAgentId: e.target.value || null })} className="w-56">
              <option value="">(tự động)</option>
              {enabled.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Row>
        </Card>
      </Section>

      <Section title="System">
        <Card className="divide-y divide-line">
          <Row label="Version">
            <span className="font-mono text-xs text-muted">{info ? `HipIDE ${info.version} · ${info.platform}` : "…"}</span>
          </Row>
          <Row label="Data directory" hint="Database, secrets (mã hoá), config dir của các account">
            <span className="flex max-w-md items-center gap-1 rounded-md bg-elev px-2 py-1">
              <Folder className="h-3.5 w-3.5 shrink-0 text-faint" />
              <span className="truncate font-mono text-xs text-muted" title={info?.dataDir}>
                {info?.dataDir ?? "…"}
              </span>
              {info && <CopyButton text={info.dataDir} />}
            </span>
          </Row>
        </Card>
      </Section>

      <Section title="Keyboard shortcuts" icon={<Keyboard className="h-4 w-4" />}>
        <Card className="grid grid-cols-2 gap-x-6 gap-y-1.5 p-3">
          {SHORTCUTS.map(([k, d]) => (
            <div key={k} className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted">{d}</span>
              <span className="flex gap-1">
                {k.split(" ").map((p) => (
                  <kbd key={p} className="rounded bg-elev px-1.5 py-0.5 font-mono text-[10px] text-fg shadow-[0_1px_0_var(--color-line)]">
                    {p}
                  </kbd>
                ))}
              </span>
            </div>
          ))}
        </Card>
      </Section>
    </div>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} className={cn("flex h-[18px] w-8 items-center rounded-full px-0.5", on ? "bg-accent" : "bg-hover")}>
      <span className={cn("h-3.5 w-3.5 rounded-full bg-white transition-transform", on && "translate-x-[14px]")} />
    </button>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-[13px] text-fg">{label}</div>
        {hint && <div className="text-[11px] text-muted">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
