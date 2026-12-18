/**
 * Retry / error helpers shared by providers (any provider MAY import these).
 *
 *   sleep(ms, signal?)                 – abortable delay (rejects with AbortError when aborted).
 *   httpStatusOf(err)                  – HTTP status from SDK errors (openai, @anthropic-ai/sdk, @google/genai, fetch wrappers).
 *   isRetryableError(err)              – 408/409/425/429/5xx/529 and network/timeout errors (never user aborts).
 *   retryAfterMs(err)                  – parses retry-after / retry-after-ms headers when present.
 *   withRetry(fn, opts)                – runs fn(attempt) with exponential backoff + jitter on retryable errors.
 *   isAbortError(err)                  – true for AbortError / APIUserAbortError.
 *   errorMessage(err)                  – a short human readable message (never includes secrets passed via headers).
 */

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; constructor?: { name?: string } };
  return e.name === "AbortError" || e.name === "APIUserAbortError" || e.constructor?.name === "APIUserAbortError";
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const e = new Error("Aborted");
  e.name = "AbortError";
  return e;
}

export function httpStatusOf(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as Record<string, any>;
  for (const v of [e.status, e.statusCode, e.code, e.response?.status, e.cause?.status]) {
    if (typeof v === "number" && v >= 100 && v < 600) return v;
  }
  return undefined;
}

function headerOf(err: unknown, name: string): string | null {
  const h = (err as any)?.headers ?? (err as any)?.response?.headers;
  if (!h) return null;
  try {
    if (typeof h.get === "function") return h.get(name);
    const v = h[name] ?? h[name.toLowerCase()];
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

export function retryAfterMs(err: unknown): number | null {
  const ms = headerOf(err, "retry-after-ms");
  if (ms && !Number.isNaN(Number(ms))) return Number(ms);
  const s = headerOf(err, "retry-after");
  if (!s) return null;
  if (!Number.isNaN(Number(s))) return Number(s) * 1000;
  const d = Date.parse(s);
  return Number.isNaN(d) ? null : Math.max(0, d - Date.now());
}

export function isRetryableError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  const status = httpStatusOf(err);
  if (status !== undefined) return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  const name = (err as any)?.name ?? "";
  const code = (err as any)?.code ?? (err as any)?.cause?.code ?? "";
  if (/APIConnection(Timeout)?Error|FetchError|TimeoutError/.test(name)) return true;
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR/.test(String(code))) return code !== "ENOTFOUND" && code !== "ECONNREFUSED";
  const msg = String((err as any)?.message ?? "");
  return /socket hang up|network|fetch failed|terminated|overloaded/i.test(msg);
}

export interface RetryOptions {
  /** extra attempts after the first (default 4) */
  retries?: number;
  /** base delay in ms (default 1000) */
  baseMs?: number;
  /** cap for one delay (default 30s) */
  maxMs?: number;
  signal?: AbortSignal;
  /** return false to stop retrying (e.g. output was already streamed) */
  shouldRetry?: (err: unknown, attempt: number) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 4;
  const base = opts.baseMs ?? 1000;
  const max = opts.maxMs ?? 30_000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (opts.signal?.aborted || attempt >= retries || !isRetryableError(err) || (opts.shouldRetry && !opts.shouldRetry(err, attempt))) throw err;
      const hinted = retryAfterMs(err);
      const delay = Math.min(max, hinted ?? base * 2 ** attempt * (0.75 + Math.random() * 0.5));
      opts.onRetry?.(err, attempt + 1, delay);
      await sleep(delay, opts.signal);
    }
  }
}

export function errorMessage(err: unknown): string {
  if (!err) return "Unknown error";
  if (typeof err === "string") return err;
  const e = err as Record<string, any>;
  const inner = e.error?.error?.message ?? e.error?.message;
  let msg = typeof inner === "string" && inner ? inner : typeof e.message === "string" ? e.message : String(err);
  const status = httpStatusOf(err);
  if (status && !msg.includes(String(status))) msg = `${status} ${msg}`;
  return msg.length > 2000 ? msg.slice(0, 2000) + "…" : msg;
}
