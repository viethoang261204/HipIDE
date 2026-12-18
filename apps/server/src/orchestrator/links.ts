/**
 * Link + attachment helpers for the orchestrator.
 *  - extractUrls: find http(s) URLs in user text
 *  - resolveLinkPart: fetch a link through ctx.connectors (Google Drive with the right account, GitHub, web...)
 *  - attachmentToBlocks: turn an attachment part into provider blocks (used by buildHistory in team.ts)
 */
import fs from "node:fs";
import path from "node:path";
import type { ContentPart } from "@hipide/shared";
import type { AppContext } from "../core/context.ts";
import type { ProviderBlock } from "../providers/types.ts";

export const MAX_LINKS_PER_MESSAGE = 5;
export const LINK_PREVIEW_MAX_CHARS = 40_000;
const LINK_TIMEOUT_MS = 60_000;

const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const TEXT_MAX_BYTES = 200 * 1024;

type LinkPart = Extract<ContentPart, { type: "link" }>;
type AttachmentPart = Extract<ContentPart, { type: "attachment" }>;

/** Extract unique http(s) URLs from free text (trailing punctuation stripped). */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  const re = /\bhttps?:\/\/[^\s<>"'`]+/gi;
  for (const m of text.matchAll(re)) {
    let url = m[0];
    // strip trailing punctuation / unbalanced closing brackets
    while (/[.,;:!?)\]}>*_]$/.test(url)) {
      const last = url[url.length - 1]!;
      if (last === ")" && (url.match(/\(/g)?.length ?? 0) >= (url.match(/\)/g)?.length ?? 0)) break;
      if (last === "]" && (url.match(/\[/g)?.length ?? 0) >= (url.match(/\]/g)?.length ?? 0)) break;
      url = url.slice(0, -1);
    }
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    } catch {
      continue;
    }
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** Merge URLs from text and explicit links, dedupe, cap at MAX_LINKS_PER_MESSAGE. */
export function collectLinks(text: string, extra: string[] = []): string[] {
  const all: string[] = [];
  for (const u of [...extra.map((s) => s.trim()).filter(Boolean), ...extractUrls(text)]) {
    if (!all.includes(u)) all.push(u);
  }
  return all.slice(0, MAX_LINKS_PER_MESSAGE);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Resolve one link into a filled link part (never throws). */
export async function resolveLinkPart(ctx: AppContext, url: string): Promise<LinkPart> {
  try {
    const r = await withTimeout(
      ctx.connectors.resolveLink(url, { maxChars: LINK_PREVIEW_MAX_CHARS }),
      LINK_TIMEOUT_MS,
      "Link fetch",
    );
    const viaId = r.via.email ?? r.via.connectorId;
    let preview = r.content ?? "";
    if (preview.length > LINK_PREVIEW_MAX_CHARS) preview = preview.slice(0, LINK_PREVIEW_MAX_CHARS) + "\n…[truncated]";
    else if (r.truncated) preview += "\n…[truncated]";
    return {
      type: "link",
      url,
      title: r.title || url,
      via: viaId ? `${r.via.method}:${viaId}` : r.via.method,
      preview,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { type: "link", url, error: msg || "Could not read this link" };
  }
}

/** Render a link part as plain text for a model (used by buildHistory). */
export function linkPartToText(part: LinkPart): string {
  if (part.error) return `[Link ${part.url} could not be read: ${part.error}]`;
  if (!part.preview) return `[Link ${part.url}]`;
  const head = `[Link content: ${part.title ?? part.url} (${part.url})${part.via ? ` via ${part.via}` : ""}]`;
  return `${head}\n${part.preview}\n[/Link content]`;
}

const TEXT_MIMES = [
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "application/graphql",
  "application/x-httpd-php",
  "application/csv",
  "application/x-ndjson",
];
const TEXT_EXTS = new Set(
  (
    "txt md markdown mdx json jsonc json5 yaml yml toml ini cfg conf env csv tsv log xml html htm css scss sass less " +
    "js mjs cjs jsx ts tsx mts cts vue svelte astro py rb go rs java kt kts scala swift c h cc cpp hpp cs fs php pl lua " +
    "sh bash zsh fish ps1 bat cmd sql graphql gql proto dart r m mm ex exs erl elm hs clj tf hcl dockerfile makefile gradle " +
    "properties gitignore editorconfig svg"
  ).split(" "),
);

function isTextLike(mime: string, name: string): boolean {
  const m = (mime || "").toLowerCase().split(";")[0]!.trim();
  if (m.startsWith("text/")) return true;
  if (TEXT_MIMES.includes(m)) return true;
  if (m.endsWith("+json") || m.endsWith("+xml")) return true;
  const base = path.basename(name).toLowerCase();
  const ext = base.includes(".") ? base.split(".").pop()! : base;
  return TEXT_EXTS.has(ext);
}

const VISION_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);

/**
 * Convert an attachment part into provider blocks (synchronous so buildHistory can stay sync):
 *  - images ≤ 5 MB → image block (base64)
 *  - text-like files ≤ 200 KB → text block with a filename header
 *  - anything else → a short note
 */
export function attachmentToBlocks(ctx: AppContext, part: AttachmentPart): ProviderBlock[] {
  const note = (why: string): ProviderBlock[] => [
    { type: "text", text: `[Attachment: ${part.name} (${part.mime || "unknown type"}, ${formatBytes(part.size)}) – ${why}]` },
  ];
  let att: ReturnType<AppContext["repos"]["attachments"]["get"]> = null;
  try {
    att = ctx.repos.attachments.get(part.attachmentId);
  } catch {
    att = null;
  }
  if (!att) return note("file no longer available");
  const mime = (att.mime || part.mime || "").toLowerCase();
  const name = att.name || part.name;
  let size = att.size ?? part.size;
  try {
    size = fs.statSync(att.path).size;
  } catch {
    return note("file missing on disk");
  }

  try {
    if (mime.startsWith("image/")) {
      if (!VISION_MIMES.has(mime === "image/jpg" ? "image/jpeg" : mime)) return note("image format not supported for vision");
      if (size > IMAGE_MAX_BYTES) return note("image too large to send (> 5 MB)");
      const data = fs.readFileSync(att.path).toString("base64");
      return [
        { type: "text", text: `[Attached image: ${name}]` },
        { type: "image", mime: mime === "image/jpg" ? "image/jpeg" : mime, dataBase64: data },
      ];
    }
    if (isTextLike(mime, name)) {
      if (size > TEXT_MAX_BYTES) return note("text file too large to inline (> 200 KB); ask the user for the relevant part");
      const buf = fs.readFileSync(att.path);
      if (buf.subarray(0, 8000).includes(0)) return note("binary content");
      return [{ type: "text", text: `[Attached file: ${name}]\n\`\`\`\n${buf.toString("utf8")}\n\`\`\`\n[/Attached file]` }];
    }
    return note("binary file, content not included");
  } catch (e) {
    return note(`could not read file: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n)) return "? B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
