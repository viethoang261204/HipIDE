/**
 * Generic web connector: fetch any public http(s) URL and turn it into readable text/markdown.
 */
import type { ResolvedLink } from "@hipide/shared";
import { RpcError } from "../core/context.ts";
import { assertHttpUrl, decodeText, fetchLimited, formatBytes, sniffHtmlCharset, truncate, DEFAULT_MAX_BYTES } from "./util/http.ts";
import { htmlToMarkdown } from "./util/html.ts";

const BOT_USER_AGENT = "HipIDE/0.1 (link reader; Node.js fetch)";

const TEXTUAL_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "application/graphql",
  "application/x-ndjson",
  "application/rss+xml",
  "application/atom+xml",
  "image/svg+xml",
]);

export function isTextualMime(mime: string): boolean {
  return mime.startsWith("text/") || TEXTUAL_MIMES.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml");
}

function looksLikeHtml(text: string): boolean {
  return /^\s*(<!doctype html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(text.slice(0, 1000));
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 2048);
  let ctrl = 0;
  for (let i = 0; i < n; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 9 || (b > 13 && b < 32)) ctrl++;
  }
  return n > 0 && ctrl / n > 0.1;
}

function fileNameFrom(url: string, headers: Headers): string {
  const cd = headers.get("content-disposition");
  const m = cd ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd) : null;
  if (m) {
    try {
      return decodeURIComponent(m[1]!);
    } catch {
      return m[1]!;
    }
  }
  try {
    const p = new URL(url).pathname.split("/").filter(Boolean).pop();
    return p ? decodeURIComponent(p) : new URL(url).hostname;
  } catch {
    return url;
  }
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export interface WebConnector {
  resolve(url: string, opts: { maxChars: number; signal?: AbortSignal }): Promise<ResolvedLink>;
}

export function createWebConnector(): WebConnector {
  return {
    async resolve(url, { maxChars, signal }) {
      let u: URL;
      try {
        u = assertHttpUrl(url);
      } catch (e) {
        throw new RpcError("bad_url", (e as Error).message);
      }
      const headers = {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,application/json;q=0.8,*/*;q=0.5",
        "Accept-Language": "en-US,en;q=0.9,vi;q=0.8",
      };
      let res;
      try {
        res = await fetchLimited(u.href, { signal, headers });
        // some sites (e.g. Wikipedia) reject browser-looking UAs from non-browsers but accept an honest bot UA
        if (res.status === 403 || res.status === 429) {
          const retry = await fetchLimited(u.href, { signal, headers: { ...headers, "User-Agent": BOT_USER_AGENT } }).catch(() => null);
          if (retry?.ok) res = retry;
        }
      } catch (e) {
        throw new RpcError("fetch_failed", (e as Error).message);
      }
      if (!res.ok) {
        const reason =
          res.status === 401 || res.status === 403
            ? "access denied (the page requires login or blocks bots)"
            : res.status === 404
              ? "not found"
              : res.status === 429
                ? "rate limited"
                : `HTTP ${res.status}`;
        throw new RpcError(res.status === 401 || res.status === 403 ? "no_access" : "fetch_failed", `Could not fetch ${u.href}: ${reason}`);
      }

      const via = { method: "web" as const };
      const cap = res.truncatedBytes ? `\n\n…[download stopped at ${formatBytes(DEFAULT_MAX_BYTES)}]` : "";
      let mime = res.mime;
      const name = fileNameFrom(res.url, res.headers);

      // binary / non-text types → metadata note
      const isPdf = mime === "application/pdf" || (!mime && /\.pdf$/i.test(u.pathname));
      if (isPdf || (!isTextualMime(mime) && mime !== "" && mime !== "text/html" && mime !== "application/xhtml+xml") || looksBinary(res.bytes)) {
        const size = res.headers.get("content-length") ? Number(res.headers.get("content-length")) : res.bytes.length;
        const kind = isPdf ? "PDF document" : mime.startsWith("image/") ? "Image" : mime.startsWith("video/") ? "Video" : mime.startsWith("audio/") ? "Audio" : "Binary file";
        const lines = [
          `${kind}: ${name}`,
          `- URL: ${res.url}`,
          `- Type: ${mime || "unknown"}`,
          `- Size: ${formatBytes(size)}${res.truncatedBytes ? " (or more)" : ""}`,
        ];
        const lm = res.headers.get("last-modified");
        if (lm) lines.push(`- Last modified: ${lm}`);
        lines.push("", isPdf ? "Text extraction from PDF files fetched from the web is not supported; open it locally or attach it to the chat." : "This is not a text document, so its content cannot be shown.");
        return { url: res.url, title: name, mime: mime || "application/octet-stream", content: lines.join("\n"), truncated: false, via };
      }

      const charset = res.charset ?? (mime === "text/html" || mime === "" ? sniffHtmlCharset(res.bytes) : null);
      const text = decodeText(res.bytes, charset);

      if (mime === "text/html" || mime === "application/xhtml+xml" || (mime === "" && looksLikeHtml(text))) {
        const ex = htmlToMarkdown(text, res.url);
        const header: string[] = [];
        if (ex.byline) header.push(`_By ${ex.byline.trim()}_`);
        const body = (header.length ? header.join("\n") + "\n\n" : "") + (ex.markdown || "(the page has no readable text – it may require JavaScript)");
        const t = truncate(body + cap, maxChars);
        return { url: res.url, title: ex.title || name || u.hostname, mime: "text/markdown", content: t.text, truncated: t.truncated || res.truncatedBytes, via };
      }

      if (!mime) mime = "text/plain";
      const content = mime.includes("json") ? prettyJson(text) : text;
      const t = truncate(content + cap, maxChars);
      return { url: res.url, title: name, mime, content: t.text, truncated: t.truncated || res.truncatedBytes, via };
    },
  };
}
