import {
  Braces,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileImage,
  FileJson,
  FileKey,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  Folder,
  FolderGit2,
  FolderOpen,
  Package,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/components/ui";

interface IconSpec {
  icon: LucideIcon;
  color: string;
}

const EXT: Record<string, IconSpec> = {};
function reg(exts: string[], icon: LucideIcon, color: string) {
  for (const e of exts) EXT[e] = { icon, color };
}
reg(["ts", "tsx", "mts", "cts"], FileCode, "#60a5fa");
reg(["js", "jsx", "mjs", "cjs"], FileCode, "#facc15");
reg(["py", "pyi"], FileCode, "#38bdf8");
reg(["rs"], FileCode, "#fb923c");
reg(["go"], FileCode, "#86a9d4");
reg(["java", "kt", "kts", "scala"], FileCode, "#f97316");
reg(["c", "h", "cpp", "hpp", "cc", "cs"], FileCode, "#818cf8");
reg(["rb", "php", "swift", "dart", "lua", "r", "ex", "exs", "zig"], FileCode, "#d99a8c");
reg(["html", "htm", "vue", "svelte", "astro", "xml"], FileCode, "#fb7185");
reg(["css", "scss", "sass", "less", "styl"], Braces, "#a9c0de");
reg(["json", "jsonc", "json5"], FileJson, "#d9b27c");
reg(["yml", "yaml", "toml", "ini", "conf", "cfg", "properties"], FileCog, "#a3a3a3");
reg(["md", "mdx", "markdown", "rst", "txt", "log"], FileText, "#94a3b8");
reg(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"], FileImage, "#34d399");
reg(["mp4", "mov", "webm", "mkv", "avi"], FileVideo, "#d99a8c");
reg(["mp3", "wav", "ogg", "flac", "m4a"], FileAudio, "#d99a8c");
reg(["zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz"], FileArchive, "#d97706");
reg(["csv", "tsv", "xlsx", "xls"], FileSpreadsheet, "#22c55e");
reg(["sh", "bash", "zsh", "ps1", "bat", "cmd", "fish"], FileTerminal, "#4ade80");
reg(["sql", "db", "sqlite", "prisma"], Database, "#38bdf8");
reg(["ttf", "otf", "woff", "woff2"], FileType, "#a9c0de");
reg(["pem", "key", "crt", "cer"], FileKey, "#f59e0b");
reg(["lock"], FileLock, "#a0a3ab");

const NAMES: Record<string, IconSpec> = {
  "package.json": { icon: Package, color: "#4ade80" },
  "pnpm-lock.yaml": { icon: FileLock, color: "#a0a3ab" },
  "package-lock.json": { icon: FileLock, color: "#a0a3ab" },
  "yarn.lock": { icon: FileLock, color: "#a0a3ab" },
  dockerfile: { icon: FileCog, color: "#38bdf8" },
  ".gitignore": { icon: FileCog, color: "#f97316" },
  ".gitattributes": { icon: FileCog, color: "#f97316" },
  ".env": { icon: FileKey, color: "#facc15" },
  license: { icon: FileText, color: "#facc15" },
};

export function fileIconSpec(name: string): IconSpec {
  const lower = name.toLowerCase();
  if (NAMES[lower]) return NAMES[lower];
  if (lower.startsWith(".env")) return NAMES[".env"];
  if (lower.startsWith("tsconfig") && lower.endsWith(".json")) return { icon: FileCog, color: "#60a5fa" };
  const ext = lower.includes(".") ? lower.split(".").pop()! : "";
  return EXT[ext] ?? { icon: File, color: "#a0a3ab" };
}

export function FileIcon({ name, className, size = 14 }: { name: string; className?: string; size?: number }) {
  const { icon: Icon, color } = fileIconSpec(name);
  return <Icon size={size} className={cn("shrink-0", className)} style={{ color }} />;
}

export function FolderIcon({ name, open, className, size = 14 }: { name: string; open?: boolean; className?: string; size?: number }) {
  const Icon = name === ".git" || name === ".github" ? FolderGit2 : open ? FolderOpen : Folder;
  return <Icon size={size} className={cn("shrink-0 text-accent/80", className)} />;
}

export function basename(p: string) {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

export function dirname(p: string) {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(0, i) : "";
}
