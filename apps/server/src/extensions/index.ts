/**
 * Extensions: the built-in Live Server plus colour themes and snippets from the Open VSX registry.
 * Only JSON is taken out of a downloaded package; nothing in it is ever run.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { strFromU8, unzipSync } from "fflate";
import type { ExtensionInfo, ExtensionTheme, MarketExtension, SnippetFile } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import { RpcError } from "../core/context.ts";
import { LiveServers } from "./live-server.ts";
import { parseJsonc } from "./jsonc.ts";

const REGISTRY = "https://open-vsx.org/api";
const MAX_VSIX = 80 * 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;
const SAFE = /^[A-Za-z0-9][\w.-]*$/;

/** what is kept on disk for an installed extension */
interface Stored extends Omit<ExtensionInfo, "themes"> {
  themes: ExtensionTheme[];
  snippetFiles: SnippetFile[];
}

async function get(url: string, timeoutMs = 20_000): Promise<Response> {
  if (!url.startsWith("https://open-vsx.org/")) throw new RpcError("bad_url", "Link tải không thuộc Open VSX");
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new RpcError("offline", `Không kết nối được Open VSX (${e instanceof Error ? e.message : e})`);
  }
  if (res.status === 404) throw new RpcError("not_found", "Không thấy extension này trên Open VSX");
  if (!res.ok) throw new RpcError("registry_error", `Open VSX trả lỗi ${res.status}`);
  return res;
}

async function download(url: string): Promise<Uint8Array> {
  const res = await get(url, 120_000);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > MAX_VSIX) throw new RpcError("too_large", "Extension quá lớn");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const market = (e: any): MarketExtension => ({
  id: `${e.namespace}.${e.name}`,
  name: e.displayName || e.name,
  publisher: e.namespace,
  version: e.version,
  description: e.description ?? "",
  downloads: e.downloadCount ?? 0,
  icon: typeof e.files?.icon === "string" ? e.files.icon : undefined,
});

export function registerExtensionRpc(ctx: AppContext): void {
  const dir = path.join(ctx.config.dataDir, "extensions");
  const live = new LiveServers(ctx);
  const installed = new Map<string, Stored>();

  const ready = (async () => {
    for (const f of await fsp.readdir(dir).catch(() => [] as string[])) {
      if (!f.endsWith(".json")) continue;
      try {
        const s = JSON.parse(await fsp.readFile(path.join(dir, f), "utf8")) as Stored;
        installed.set(s.id, s);
      } catch (e) {
        ctx.log.warn(`[extensions] cannot read ${f}`, e);
      }
    }
  })();

  const info = ({ themes, snippetFiles: _, ...s }: Stored): ExtensionInfo => ({ ...s, themes: themes.map(({ label, type }) => ({ label, type })) });
  const list = () => [...installed.values()].map(info).sort((a, b) => a.name.localeCompare(b.name));
  const changed = () => ctx.bus.emit("ext.updated", list());
  const fileOf = (id: string) => path.join(dir, `${id.toLowerCase()}.json`);

  async function install(id: string): Promise<ExtensionInfo> {
    const dot = id.indexOf(".");
    const [namespace, name] = [id.slice(0, dot), id.slice(dot + 1)];
    if (dot < 1 || !SAFE.test(namespace) || !SAFE.test(name)) throw new RpcError("bad_id", `Tên extension không hợp lệ: ${id}`);
    const meta = (await (await get(`${REGISTRY}/${namespace}/${name}`)).json()) as any;
    if (meta.files?.manifest) {
      // look at the manifest first: most packages are code and not worth downloading
      const m = parseJsonc(await (await get(meta.files.manifest)).text()) as any;
      requireUsable(m);
    }
    if (!meta.files?.download) throw new RpcError("no_package", "Extension này không có gói tải về");
    const s = unpack(await download(meta.files.download), market(meta));
    await fsp.mkdir(dir, { recursive: true });
    const tmp = fileOf(s.id) + ".tmp";
    await fsp.writeFile(tmp, JSON.stringify(s));
    await fsp.rename(tmp, fileOf(s.id));
    installed.set(s.id, s);
    changed();
    return info(s);
  }

  const r = ctx.rpc;
  r.register("ext.search", async (p) => {
    const q = new URLSearchParams({ query: p.query?.trim() ?? "", size: "30", offset: String(Math.max(0, p.offset ?? 0)) });
    if (p.category) q.set("category", p.category);
    if (!p.query?.trim()) q.set("sortBy", "downloadCount");
    const d = (await (await get(`${REGISTRY}/-/search?${q}`)).json()) as any;
    return { items: (d.extensions ?? []).filter((e: any) => !e.deprecated).map(market), total: d.totalSize ?? 0 };
  });
  r.register("ext.list", async () => {
    await ready;
    return list();
  });
  r.register("ext.install", async (p) => {
    await ready;
    return install(p.id);
  });
  r.register("ext.uninstall", async (p) => {
    await ready;
    if (installed.delete(p.id)) {
      await fsp.rm(fileOf(p.id), { force: true });
      changed();
    }
    return { ok: true as const };
  });
  r.register("ext.theme", async (p) => {
    await ready;
    const t = installed.get(p.id)?.themes.find((x) => x.label === p.label);
    if (!t) throw new RpcError("not_found", "Theme này chưa được cài");
    return t;
  });
  r.register("ext.snippets", async () => {
    await ready;
    return [...installed.values()].flatMap((s) => s.snippetFiles);
  });

  r.register("live.list", () => live.list());
  r.register("live.start", (p) => live.start(p.projectId, p.path));
  r.register("live.stop", (p) => {
    live.stop(p.projectId);
    return { ok: true as const };
  });
}

function requireUsable(manifest: any): void {
  const c = manifest?.contributes ?? {};
  if (c.themes?.length || c.snippets?.length) return;
  throw new RpcError(
    "unsupported",
    c.iconThemes?.length ? "Bộ icon file của VS Code chưa dùng được trong HipIDE" : "Extension này phải chạy code trong lõi VS Code nên HipIDE không chạy được. Cài được: theme màu và snippet",
  );
}

/** Reads theme and snippet JSON out of a .vsix (a zip). Exported for tests. */
export function unpack(zip: Uint8Array, base: MarketExtension): Stored {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, { filter: (f) => f.name.startsWith("extension/") && /\.(json|code-snippets)$/i.test(f.name) && !f.name.includes("/node_modules/") && f.originalSize <= MAX_JSON });
  } catch {
    throw new RpcError("bad_package", "Gói extension bị hỏng");
  }
  const read = (rel: string): any => {
    const raw = files[path.posix.join("extension", path.posix.normalize("/" + rel.replace(/\\/g, "/")))];
    return raw ? parseJsonc(strFromU8(raw)) : null;
  };
  const manifest = read("package.json");
  if (!manifest) throw new RpcError("bad_package", "Gói extension thiếu package.json");
  requireUsable(manifest);
  let nls: any = {};
  try {
    nls = read("package.nls.json") ?? {};
  } catch {
    /* labels stay as they are */
  }
  const label = (s: unknown, fallback: string): string => {
    const text = typeof s === "string" ? s : fallback;
    const v = /^%(.+)%$/.exec(text) ? nls[text.slice(1, -1)] : text;
    return (typeof v === "string" ? v : v?.message) || fallback;
  };

  const loadTheme = (rel: string, depth = 0): { colors: Record<string, string>; tokenColors: any[] } => {
    const t = read(rel);
    if (!t) throw new Error("theme file missing or not JSON");
    const parent = typeof t.include === "string" && depth < 8 ? loadTheme(path.posix.join(path.posix.dirname(rel), t.include), depth + 1) : { colors: {}, tokenColors: [] };
    const own: any[] = Array.isArray(t.tokenColors) ? t.tokenColors : [];
    return { colors: { ...parent.colors, ...t.colors }, tokenColors: [...parent.tokenColors, ...own] };
  };

  const themes: ExtensionTheme[] = [];
  for (const t of manifest.contributes.themes ?? []) {
    try {
      const { colors, tokenColors } = loadTheme(t.path);
      const flat = tokenColors.flatMap((r) => {
        const scopes = typeof r.scope === "string" ? r.scope.split(",") : Array.isArray(r.scope) ? r.scope : [""];
        const s = r.settings ?? {};
        return s.foreground || s.fontStyle != null ? [{ scopes: scopes.map((x: unknown) => String(x).trim()), foreground: s.foreground, fontStyle: s.fontStyle }] : [];
      });
      const name = label(t.label, t.id ?? path.posix.basename(t.path, ".json"));
      if (!themes.some((x) => x.label === name)) themes.push({ label: name, type: t.uiTheme === "vs" || t.uiTheme === "hc-light" ? "light" : "dark", colors, rules: flat });
    } catch {
      /* e.g. an old .tmTheme file: leave that one out */
    }
  }
  const snippetFiles: SnippetFile[] = [];
  let count = 0;
  for (const s of manifest.contributes.snippets ?? []) {
    try {
      const items = Object.entries(read(s.path) ?? {}).flatMap(([name, v]: [string, any]) => {
        if (!v?.prefix || v.body == null) return [];
        return [{ name, prefixes: [v.prefix].flat().map(String), body: [v.body].flat().join("\n"), description: [v.description ?? ""].flat().join(" "), scope: typeof v.scope === "string" ? v.scope : undefined }];
      });
      count += items.length;
      if (items.length) snippetFiles.push({ language: s.language ?? "", items });
    } catch {
      /* unreadable snippet file */
    }
  }
  if (!themes.length && !snippetFiles.length) throw new RpcError("unsupported", "Không đọc được theme hay snippet nào trong extension này");
  return { ...base, themes, snippetFiles, snippets: count };
}
