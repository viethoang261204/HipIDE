import icons from "virtual:file-icons";
import { cn } from "@/components/ui";

const own = (t: Record<string, string>, k: string) => (Object.hasOwn(t, k) ? t[k] : undefined);

function fileIcon(name: string): string {
  const lower = name.toLowerCase();
  const exact = own(icons.names, lower);
  if (exact) return exact;
  // the longest extension wins: "a.test.ts" → "test.ts", then "ts"
  for (let i = lower.indexOf("."); i >= 0; i = lower.indexOf(".", i + 1)) {
    const hit = own(icons.exts, lower.slice(i + 1));
    if (hit) return hit;
  }
  return lower.startsWith(".env") ? "tune" : icons.file;
}

function Icon({ icon, size, className }: { icon: string; size: number; className?: string }) {
  return <img src={`/file-icons/${icon}.svg`} alt="" draggable={false} width={size} height={size} className={cn("shrink-0", className)} />;
}

export function FileIcon({ name, className, size = 16 }: { name: string; className?: string; size?: number }) {
  return <Icon icon={fileIcon(name)} size={size} className={className} />;
}

export function FolderIcon({ name, open, className, size = 16 }: { name: string; open?: boolean; className?: string; size?: number }) {
  const icon = own(open ? icons.foldersOpen : icons.folders, name.toLowerCase()) ?? (open ? icons.folderOpen : icons.folder);
  return <Icon icon={icon} size={size} className={className} />;
}

export function basename(p: string) {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

export function dirname(p: string) {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i) : "";
}
