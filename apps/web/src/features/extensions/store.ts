/** Which extensions exist, which are on, and the live servers that run. */
import { create } from "zustand";
import type { ExtensionInfo, ID, LiveServer } from "@hipide/shared";
import { client, onEvent, onReconnect, rpc } from "@/lib/rpc";
import { dataStore, useSettings } from "@/stores/data";
import { toast } from "@/components/ui";

export type BuiltinId = "live-server" | "prettier" | "emmet" | "error-lens" | "git-blame" | "markdown-preview" | "auto-save";

export interface Builtin {
  id: BuiltinId;
  name: string;
  description: string;
  /** other words people search for */
  keywords: string;
  /** on unless the user says otherwise */
  on: boolean;
}

export const BUILTINS: Builtin[] = [
  { id: "live-server", name: "Live Server", description: "Mở trang web của project trong trình duyệt, lưu file là trang tự tải lại", keywords: "go live reload html ritwickdey preview", on: true },
  { id: "prettier", name: "Prettier", description: "Làm đẹp code bằng Shift+Alt+F, hoặc tự chạy mỗi lần lưu", keywords: "format formatter esbenp code", on: true },
  { id: "emmet", name: "Emmet", description: "Gõ tắt HTML và CSS, ví dụ ul>li*3", keywords: "html css jsx abbreviation", on: true },
  { id: "error-lens", name: "Error Lens", description: "Hiện lỗi ngay cuối dòng code", keywords: "error warning diagnostics lint usernamehw", on: true },
  { id: "git-blame", name: "Git Blame", description: "Hiện ai sửa dòng đang đứng, lúc nào, trong commit nào", keywords: "gitlens eamodio history author", on: true },
  { id: "markdown-preview", name: "Markdown Preview", description: "Xem trước file .md cạnh khung sửa", keywords: "md readme all in one", on: true },
  { id: "auto-save", name: "Auto Save", description: "Tự lưu file sau khi ngừng gõ 1 giây", keywords: "autosave", on: false },
];

const byDefault = (id: BuiltinId) => BUILTINS.find((b) => b.id === id)!.on;

export function extEnabled(id: BuiltinId): boolean {
  return dataStore.get().settings?.extensions?.[id] ?? byDefault(id);
}
export function useExtEnabled(id: BuiltinId): boolean {
  return useSettings()?.extensions?.[id] ?? byDefault(id);
}

export const failed = (title: string) => (e: unknown) => void toast.error(title, { description: e instanceof Error ? e.message : String(e) });

interface ExtState {
  installed: ExtensionInfo[];
  live: LiveServer[];
}
export const useExt = create<ExtState>()(() => ({ installed: [], live: [] }));

export function setExtEnabled(id: BuiltinId, on: boolean) {
  if (id === "live-server" && !on) for (const s of useExt.getState().live) void stopLive(s.projectId);
  dataStore.updateSettings({ extensions: { ...dataStore.get().settings?.extensions, [id]: on } }).catch(failed("Không lưu được cài đặt"));
}

let synced = false;
export function syncExtensions() {
  if (synced) return;
  synced = true;
  const load = () => {
    rpc("ext.list", {}).then(
      (installed) => useExt.setState({ installed }),
      () => undefined,
    );
    rpc("live.list", {}).then(
      (live) => useExt.setState({ live }),
      () => undefined,
    );
  };
  onReconnect(load);
  if (client.state === "open") load();
  onEvent("ext.updated", (installed) => useExt.setState({ installed }));
  onEvent("live.updated", (live) => useExt.setState({ live }));
}

export const useLiveServer = (projectId: ID | null) => useExt((s) => s.live.find((l) => l.projectId === projectId));

/** Start (or reuse) the project's live server and open it in the browser. */
export async function goLive(projectId: ID, path?: string) {
  try {
    const { url } = await rpc("live.start", { projectId, path });
    window.open(url, "_blank", "noopener");
  } catch (e) {
    failed("Không mở được Live Server")(e);
  }
}
export const stopLive = (projectId: ID) => rpc("live.stop", { projectId }).then(() => undefined, failed("Không tắt được Live Server"));
