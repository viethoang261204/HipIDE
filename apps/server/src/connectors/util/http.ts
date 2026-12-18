/**
 * Small HTTP helpers shared by the web / github connectors:
 * bounded fetch (timeout + byte cap), charset-aware decoding, truncation, a TTL LRU cache.
 */

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 HipIDE/0.1";

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public url: string,
    public body?: string,
  ) {
    super(message);
  }
}

export interface FetchedBody {
  status: number;
  ok: boolean;
  /** final URL after redirects */
  url: string;
  headers: Headers;
  /** lower-cased mime without parameters, e.g. "text/html" */
  mime: string;
  charset: string | null;
  bytes: Uint8Array;
  /** true when the body was cut at maxBytes */
  truncatedBytes: boolean;
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  body?: string;
}

/** Throws for anything that is not an absolute http(s) URL. */
export function assertHttpUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Unsupported URL scheme "${u.protocol}" – only http(s) links can be fetched`);
  }
  return u;
}

export function parseContentType(ct: string | null): { mime: string; charset: string | null } {
  if (!ct) return { mime: "", charset: null };
  const [mimePart, ...params] = ct.split(";");
  let charset: string | null = null;
  for (const p of params) {
    const m = /^\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(p);
    if (m) charset = m[1]!.toLowerCase();
  }
  return { mime: (mimePart ?? "").trim().toLowerCase(), charset };
}

/** fetch with timeout, redirect following and a byte cap (stream is cancelled past the cap). */
export async function fetchLimited(url: string, opts: FetchOptions = {}): Promise<FetchedBody> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? "GET",
      headers: { "User-Agent": USER_AGENT, ...(opts.headers ?? {}) },
      redirect: "follow",
      signal,
      body: opts.body,
    });
  } catch (e) {
    if (timeout.aborted) throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s: ${url}`);
    if (opts.signal?.aborted) throw new Error("Request aborted");
    const cause = (e as { cause?: { code?: string; message?: string } })?.cause;
    throw new Error(`Network error fetching ${url}: ${cause?.code ?? cause?.message ?? (e as Error).message}`);
  }

  const finalUrl = res.url || url;
  // guard against redirects to something odd (fetch only follows http(s), but be explicit)
  if (!/^https?:/i.test(finalUrl)) throw new Error(`Redirected to unsupported URL: ${finalUrl}`);

  const { mime, charset } = parseContentType(res.headers.get("content-type"));
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncatedBytes = false;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > maxBytes) {
          chunks.push(value.subarray(0, maxBytes - total));
          total = maxBytes;
          truncatedBytes = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } catch (e) {
      if (timeout.aborted) throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s: ${url}`);
      throw new Error(`Error reading response from ${url}: ${(e as Error).message}`);
    }
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { status: res.status, ok: res.ok, url: finalUrl, headers: res.headers, mime, charset, bytes, truncatedBytes };
}

export function decodeText(bytes: Uint8Array, charset: string | null): string {
  if (charset) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(bytes);
    } catch {
      /* unknown label – fall through */
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Sniff <meta charset> / http-equiv in the first 4KB of an HTML document. */
export function sniffHtmlCharset(bytes: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const m = /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9_\-:.]+)/i.exec(head);
  return m ? m[1]!.toLowerCase() : null;
}

/** Truncate to maxChars, appending a visible marker. */
export function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || text.length <= maxChars) return { text, truncated: false };
  const cut = text.slice(0, maxChars);
  return { text: `${cut}\n\n…[truncated – ${text.length - maxChars} more characters]`, truncated: true };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Minimal LRU with per-entry TTL. */
export class TtlLru<V> {
  private map = new Map<string, { value: V; expires: number }>();
  constructor(
    private max: number,
    private ttlMs: number,
  ) {}
  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + this.ttlMs });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  clear(): void {
    this.map.clear();
  }
}
