/**
 * Web search backends: Brave Search API, Tavily API (when a key is configured), else DuckDuckGo HTML
 * (no key needed; parsed with linkedom), with DuckDuckGo Lite as a fallback.
 */
import { parseHTML } from "linkedom";
import type { AppContext } from "../../core/context.ts";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const TIMEOUT_MS = 15_000;

function clean(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Look up a configured key: secrets store, kv `settings.<name>`, or settings object. Never logged. */
function findKey(ctx: AppContext, name: string): string | null {
  const candidates: Array<() => unknown> = [
    () => ctx.secrets.get(`settings.${name}`),
    () => ctx.repos.kv.get(`settings.${name}`),
    () => ctx.repos.settings.get()[name],
  ];
  for (const get of candidates) {
    try {
      const v = get();
      if (typeof v === "string" && v.trim()) return v.trim();
    } catch {
      /* ignore */
    }
  }
  return null;
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, t]) : t;
}

async function brave(key: string, query: string, max: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const u = new URL("https://api.search.brave.com/res/v1/web/search");
  u.searchParams.set("q", query);
  u.searchParams.set("count", String(Math.min(max, 20)));
  const res = await fetch(u, {
    headers: { accept: "application/json", "x-subscription-token": key },
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);
  const data = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
  return (data.web?.results ?? [])
    .filter((r) => r.url)
    .slice(0, max)
    .map((r) => ({ title: clean(stripTags(r.title ?? r.url!)), url: r.url!, snippet: clean(stripTags(r.description ?? "")) }));
}

async function tavily(key: string, query: string, max: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ api_key: key, query, max_results: Math.min(max, 20), search_depth: "basic" }),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? [])
    .filter((r) => r.url)
    .slice(0, max)
    .map((r) => ({ title: clean(r.title ?? r.url!), url: r.url!, snippet: clean(r.content ?? "").slice(0, 400) }));
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

/** DuckDuckGo wraps result links as //duckduckgo.com/l/?uddg=<encoded target>. */
function unwrapDdg(href: string | null): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const target = u.searchParams.get("uddg");
    if (target) return target;
    if (u.hostname.endsWith("duckduckgo.com")) {
      if (u.pathname.startsWith("/y.js")) return null; // ads
      return null;
    }
    return u.toString();
  } catch {
    return null;
  }
}

async function ddgHtml(query: string, max: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch("https://html.duckduckgo.com/html/", {
    method: "POST",
    headers: {
      "user-agent": UA,
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html,application/xhtml+xml",
      "accept-language": "en-US,en;q=0.9,vi;q=0.8",
      referer: "https://html.duckduckgo.com/",
    },
    body: new URLSearchParams({ q: query, b: "", kl: "" }).toString(),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  const { document } = parseHTML(html);
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const el of Array.from(document.querySelectorAll(".result")) as any[]) {
    if (el.classList?.contains("result--ad")) continue;
    const a = el.querySelector("a.result__a");
    if (!a) continue;
    const url = unwrapDdg(a.getAttribute("href"));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      title: clean(a.textContent) || url,
      url,
      snippet: clean(el.querySelector(".result__snippet")?.textContent),
    });
    if (out.length >= max) break;
  }
  return out;
}

async function ddgLite(query: string, max: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetch("https://lite.duckduckgo.com/lite/", {
    method: "POST",
    headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
    body: new URLSearchParams({ q: query }).toString(),
    signal: withTimeout(signal),
  });
  if (!res.ok) throw new Error(`DuckDuckGo Lite HTTP ${res.status}`);
  const { document } = parseHTML(await res.text());
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const a of Array.from(document.querySelectorAll("a.result-link")) as any[]) {
    const url = unwrapDdg(a.getAttribute("href"));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    // snippet lives in the next table rows: <tr><td class="result-snippet">
    let snippet = "";
    let row = a.closest("tr")?.nextElementSibling;
    for (let i = 0; row && i < 2; i++, row = row.nextElementSibling) {
      const s = row.querySelector(".result-snippet");
      if (s) {
        snippet = clean(s.textContent);
        break;
      }
    }
    out.push({ title: clean(a.textContent) || url, url, snippet });
    if (out.length >= max) break;
  }
  return out;
}

export async function webSearch(
  ctx: AppContext,
  query: string,
  max: number,
  signal?: AbortSignal,
): Promise<{ engine: string; results: SearchResult[] }> {
  const errors: string[] = [];
  const braveKey = findKey(ctx, "braveApiKey");
  if (braveKey) {
    try {
      return { engine: "Brave", results: await brave(braveKey, query, max, signal) };
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  const tavilyKey = findKey(ctx, "tavilyApiKey");
  if (tavilyKey) {
    try {
      return { engine: "Tavily", results: await tavily(tavilyKey, query, max, signal) };
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  try {
    const results = await ddgHtml(query, max, signal);
    if (results.length) return { engine: "DuckDuckGo", results };
  } catch (e) {
    if (signal?.aborted) throw e;
    errors.push((e as Error).message);
  }
  try {
    return { engine: "DuckDuckGo Lite", results: await ddgLite(query, max, signal) };
  } catch (e) {
    errors.push((e as Error).message);
  }
  throw new Error(errors.join("; ") || "all search backends failed");
}
