/**
 * Web tools: read_link, web_fetch, web_search. category "web", readOnly.
 */
import type { AppContext } from "../../core/context.ts";
import type { Tool, ToolResult } from "../types.ts";
import { webSearch } from "./search.ts";

const READ_LINK_MAX = 60_000;

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}

function viaLabel(via: { connectorId?: string; email?: string; method: string }): string {
  return via.email ? `${via.method}:${via.email}` : via.method;
}

function validUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("`url` is required");
  let s = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`Unsupported URL scheme: ${u.protocol}`);
  return u.toString();
}

async function resolveAsResult(ctx: AppContext, rawUrl: unknown, maxChars: number): Promise<ToolResult> {
  let url: string;
  try {
    url = validUrl(rawUrl);
  } catch (e) {
    return { content: `Invalid URL: ${errorMessage(e)}`, isError: true };
  }
  try {
    const link = await ctx.connectors.resolveLink(url, { maxChars });
    let content = link.content ?? "";
    let truncated = link.truncated;
    if (content.length > maxChars) {
      content = content.slice(0, maxChars);
      truncated = true;
    }
    const header = [
      `Title: ${link.title || "(untitled)"}`,
      `URL: ${link.url || url}`,
      `Via: ${viaLabel(link.via)}`,
      `Type: ${link.mime || "unknown"}`,
    ].join("\n");
    return {
      content: `${header}\n\n${content}${truncated ? `\n\n[… truncated at ${maxChars} characters]` : ""}`,
    };
  } catch (e) {
    const code = (e as { code?: string })?.code;
    const hint =
      code === "no_access"
        ? " None of the connected accounts can open this link. Ask the user to connect a Google account (Settings → Connectors) that has access, or to share the file."
        : "";
    return { content: `Could not read ${url}: ${errorMessage(e)}.${hint}`, isError: true };
  }
}

export function registerWebTools(ctx: AppContext): void {
  const readLink: Tool = {
    name: "read_link",
    description:
      "Read the content of a link the user shared: Google Drive / Docs / Sheets / Slides (read with whichever connected Google account has access), GitHub (repos, files, issues, PRs), or any web page. Returns title, which account/method read it, and the content as markdown/text (max 60k chars).",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "The full URL to read" } },
      required: ["url"],
      additionalProperties: false,
    },
    readOnly: true,
    category: "web",
    summarize: (input: { url?: string }) => `Read ${input?.url ?? "link"}`,
    execute: (input: { url?: unknown }) => resolveAsResult(ctx, input?.url, READ_LINK_MAX),
  };

  const webFetch: Tool = {
    name: "web_fetch",
    description:
      "Fetch a URL and return its main content converted to markdown/text. Works for normal web pages, raw files, and also Google/GitHub links via connected accounts.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to fetch (http/https)" },
        max_chars: { type: "integer", minimum: 500, maximum: 200000, description: "Maximum characters to return (default 30000)" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    readOnly: true,
    category: "web",
    summarize: (input: { url?: string }) => `Fetch ${input?.url ?? "url"}`,
    execute: (input: { url?: unknown; max_chars?: unknown }) => {
      const n = Number(input?.max_chars);
      const max = Number.isFinite(n) && n > 0 ? Math.min(Math.max(Math.floor(n), 500), 200_000) : 30_000;
      return resolveAsResult(ctx, input?.url, max);
    },
  };

  const webSearchTool: Tool = {
    name: "web_search",
    description:
      "Search the web and return a list of results (title, URL, snippet). Uses Brave/Tavily when an API key is configured, otherwise DuckDuckGo. Follow up with web_fetch to read a result.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        max_results: { type: "integer", minimum: 1, maximum: 25, description: "Number of results (default 8)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    readOnly: true,
    category: "web",
    summarize: (input: { query?: string }) => `Search "${input?.query ?? ""}"`,
    async execute(input: { query?: unknown; max_results?: unknown }, tctx) {
      const query = typeof input?.query === "string" ? input.query.trim() : "";
      if (!query) return { content: "`query` is required", isError: true };
      const n = Number(input?.max_results);
      const max = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 25) : 8;
      try {
        const { engine, results } = await webSearch(ctx, query, max, tctx.signal);
        if (!results.length) return { content: `No results for "${query}" (${engine}).` };
        const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`);
        return { content: `Search results for "${query}" (${engine}):\n\n${lines.join("\n\n")}` };
      } catch (e) {
        return { content: `Web search failed: ${errorMessage(e)}`, isError: true };
      }
    },
  };

  for (const t of [readLink, webFetch, webSearchTool]) ctx.tools.register(t);
}
