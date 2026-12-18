/**
 * GitHub connector: personal access tokens stored as ctx.secrets "connector:<id>".
 * Resolves github.com blob / tree / repo / issue / PR / commit URLs, raw.githubusercontent.com and gists.
 * Works anonymously for public content when no token (or no token with access) exists.
 */
import { lookup as mimeLookup } from "mime-types";
import type { Connector, ID, ResolvedLink } from "@hipide/shared";
import { RpcError, type AppContext } from "../core/context.ts";
import { HttpError, decodeText, fetchLimited, formatBytes, truncate } from "./util/http.ts";

const API = "https://api.github.com";

export interface GithubConnector {
  canHandle(url: string): boolean;
  /** null → URL is on GitHub but not a pattern we understand (caller falls back to the web fetcher) */
  resolve(url: string, opts: { preferConnectorId?: ID; maxChars: number; signal?: AbortSignal }): Promise<ResolvedLink | null>;
  add(input: { token: string; label?: string }): Promise<Connector>;
}

type Target =
  | { type: "repo"; owner: string; repo: string }
  | { type: "blob"; owner: string; repo: string; rest: string[] }
  | { type: "tree"; owner: string; repo: string; rest: string[] }
  | { type: "issue"; owner: string; repo: string; number: number; isPull: boolean }
  | { type: "commit"; owner: string; repo: string; sha: string }
  | { type: "gist"; id: string }
  | { type: "raw"; url: string };

function decodeSeg(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseGithubUrl(raw: string): Target | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.split("/").filter(Boolean).map(decodeSeg);
  if (host === "raw.githubusercontent.com" || host === "gist.githubusercontent.com") {
    return segs.length >= 3 ? { type: "raw", url: u.href } : null;
  }
  if (host === "gist.github.com") {
    const id = segs.length >= 2 ? segs[1] : segs[0];
    if (id && /^[0-9a-f]{5,}$/i.test(id)) return { type: "gist", id };
    return null;
  }
  if (host !== "github.com" && host !== "www.github.com") return null;
  if (segs.length < 2) return null;
  const owner = segs[0]!;
  const repo = segs[1]!.replace(/\.git$/i, "");
  const reserved = new Set(["orgs", "settings", "marketplace", "topics", "collections", "sponsors", "notifications", "login", "search", "features", "explore", "apps", "users"]);
  if (reserved.has(owner.toLowerCase())) return null;
  if (segs.length === 2) return { type: "repo", owner, repo };
  const kind = segs[2]!;
  const rest = segs.slice(3);
  switch (kind) {
    case "blob":
      return rest.length >= 2 ? { type: "blob", owner, repo, rest } : null;
    case "tree":
      return rest.length >= 1 ? { type: "tree", owner, repo, rest } : { type: "repo", owner, repo };
    case "issues":
    case "pull":
    case "pulls": {
      const n = Number(rest[0]);
      if (Number.isInteger(n) && n > 0) return { type: "issue", owner, repo, number: n, isPull: kind !== "issues" };
      return null;
    }
    case "commit":
      return rest[0] && /^[0-9a-f]{7,40}$/i.test(rest[0]) ? { type: "commit", owner, repo, sha: rest[0] } : null;
    default:
      return null;
  }
}

function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 4096);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

function langOf(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = { ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js", py: "python", rs: "rust", go: "go", java: "java", kt: "kotlin", rb: "ruby", php: "php", cs: "csharp", cpp: "cpp", cc: "cpp", c: "c", h: "c", hpp: "cpp", swift: "swift", sh: "bash", bash: "bash", ps1: "powershell", yml: "yaml", yaml: "yaml", json: "json", toml: "toml", sql: "sql", html: "html", css: "css", scss: "scss", vue: "vue", svelte: "svelte", xml: "xml", dockerfile: "dockerfile" };
  return map[ext] ?? "";
}

function fileBody(path: string, text: string): { content: string; mime: string } {
  if (/\.(md|markdown|mdx)$/i.test(path)) return { content: text, mime: "text/markdown" };
  if (/\.txt$/i.test(path)) return { content: text, mime: "text/plain" };
  const lang = langOf(path);
  const fence = text.includes("```") ? "~~~~" : "```";
  return { content: `${fence}${lang}\n${text}\n${fence}`, mime: (mimeLookup(path) || "text/plain") as string };
}

interface Cred {
  connector: Connector | null;
  token: string | null;
}

export function createGithubConnector(ctx: AppContext): GithubConnector {
  async function api(path: string, cred: Cred, opts: { accept?: string; signal?: AbortSignal; maxBytes?: number } = {}) {
    const headers: Record<string, string> = {
      Accept: opts.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (cred.token) headers.Authorization = `Bearer ${cred.token}`;
    const url = path.startsWith("http") ? path : API + path;
    const res = await fetchLimited(url, { headers, signal: opts.signal, maxBytes: opts.maxBytes });
    if (!res.ok) {
      const body = decodeText(res.bytes.subarray(0, 2000), "utf-8");
      let msg = `HTTP ${res.status}`;
      try {
        msg = (JSON.parse(body) as { message?: string }).message ?? msg;
      } catch {
        /* not json */
      }
      if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
        const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000;
        msg = `GitHub API rate limit exceeded${reset ? ` (resets ${new Date(reset).toLocaleTimeString()})` : ""}${cred.token ? "" : " – add a GitHub token connector for higher limits"}`;
      }
      throw new HttpError(res.status, msg, url, body);
    }
    return res;
  }
  const json = async <T = any>(path: string, cred: Cred, signal?: AbortSignal): Promise<T> => {
    const res = await api(path, cred, { signal });
    return JSON.parse(decodeText(res.bytes, "utf-8")) as T;
  };
  const text = async (path: string, cred: Cred, accept: string, signal?: AbortSignal) => {
    const res = await api(path, cred, { accept, signal });
    return { text: decodeText(res.bytes, "utf-8"), bytes: res.bytes, truncatedBytes: res.truncatedBytes };
  };

  const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

  // ── resolvers ──────────────────────────────────────────────

  async function resolveContents(owner: string, repo: string, rest: string[], cred: Cred, maxChars: number, signal?: AbortSignal): Promise<{ title: string; mime: string; content: string; truncated: boolean }> {
    let lastErr: unknown = null;
    // refs may contain "/" – try progressively longer ref prefixes
    for (let i = 1; i <= Math.min(rest.length, 6); i++) {
      const ref = rest.slice(0, i).join("/");
      const path = rest.slice(i).join("/");
      const q = `?ref=${encodeURIComponent(ref)}`;
      try {
        const meta = await json<any>(`/repos/${owner}/${repo}/contents/${enc(path)}${q}`, cred, signal);
        if (Array.isArray(meta)) {
          const entries = [...meta].sort((a, b) => (a.type === b.type ? String(a.name).localeCompare(String(b.name)) : a.type === "dir" ? -1 : 1));
          const lines = entries.map((e) => (e.type === "dir" ? `- ${e.name}/` : `- ${e.name}${typeof e.size === "number" ? ` (${formatBytes(e.size)})` : ""}`));
          const readme = entries.find((e) => e.type === "file" && /^readme(\.md|\.markdown|\.txt|\.rst)?$/i.test(e.name));
          let readmeText = "";
          if (readme) {
            try {
              readmeText = (await text(`/repos/${owner}/${repo}/contents/${enc(readme.path)}${q}`, cred, "application/vnd.github.raw", signal)).text;
            } catch {
              /* optional */
            }
          }
          const content = `# ${owner}/${repo}${path ? `/${path}` : ""} @ ${ref}\n\n${entries.length} entries:\n\n${lines.join("\n")}${readmeText ? `\n\n## ${readme.name}\n\n${readmeText}` : ""}`;
          const t = truncate(content, maxChars);
          return { title: `${owner}/${repo}/${path || ""} (${ref})`, mime: "text/markdown", content: t.text, truncated: t.truncated };
        }
        if (meta.type === "submodule") {
          return { title: path, mime: "text/plain", content: `Submodule ${path} → ${meta.submodule_git_url ?? "?"} @ ${meta.sha}`, truncated: false };
        }
        if (meta.type === "symlink") {
          return { title: path, mime: "text/plain", content: `Symlink ${path} → ${meta.target ?? "?"}`, truncated: false };
        }
        // a file: fetch raw bytes (contents API json only inlines ≤1MB)
        const raw = await api(`/repos/${owner}/${repo}/contents/${enc(path)}${q}`, cred, { accept: "application/vnd.github.raw", signal });
        const name = path.split("/").pop() ?? path;
        if (looksBinary(raw.bytes)) {
          return {
            title: name,
            mime: (mimeLookup(path) || "application/octet-stream") as string,
            content: `Binary file ${owner}/${repo}/${path} @ ${ref}\n- Size: ${formatBytes(meta.size ?? raw.bytes.length)}\n- Download: ${meta.download_url ?? meta.html_url}`,
            truncated: false,
          };
        }
        const body = fileBody(path, decodeText(raw.bytes, "utf-8"));
        const t = truncate(body.content, maxChars);
        return { title: `${name} – ${owner}/${repo}@${ref}`, mime: body.mime, content: t.text, truncated: t.truncated || raw.truncatedBytes };
      } catch (e) {
        lastErr = e;
        if (e instanceof HttpError && e.status === 404 && i < rest.length) continue;
        throw e;
      }
    }
    throw lastErr ?? new HttpError(404, "Not Found", `${owner}/${repo}`);
  }

  async function resolveRepo(owner: string, repo: string, cred: Cred, maxChars: number, signal?: AbortSignal) {
    const r = await json<any>(`/repos/${owner}/${repo}`, cred, signal);
    const branch: string = r.default_branch ?? "main";
    const [readme, tree] = await Promise.all([
      text(`/repos/${owner}/${repo}/readme`, cred, "application/vnd.github.raw", signal).catch(() => null),
      json<any>(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`, cred, signal).catch(() => null),
    ]);
    const meta = [
      `# ${r.full_name}`,
      r.description ? `\n${r.description}\n` : "",
      `- Visibility: ${r.private ? "private" : "public"}${r.fork ? " (fork)" : ""}${r.archived ? " (archived)" : ""}`,
      `- Default branch: ${branch}`,
      r.language ? `- Language: ${r.language}` : "",
      `- Stars: ${r.stargazers_count ?? 0} · Forks: ${r.forks_count ?? 0} · Open issues: ${r.open_issues_count ?? 0}`,
      r.license?.spdx_id ? `- License: ${r.license.spdx_id}` : "",
      r.topics?.length ? `- Topics: ${r.topics.join(", ")}` : "",
      r.homepage ? `- Homepage: ${r.homepage}` : "",
      r.pushed_at ? `- Last push: ${r.pushed_at}` : "",
    ].filter(Boolean);
    let treeMd = "";
    if (tree?.tree) {
      const items: Array<{ path: string; type: string; size?: number }> = tree.tree;
      const MAX = 300;
      const lines = items.slice(0, MAX).map((e) => `${e.path}${e.type === "tree" ? "/" : ""}`);
      treeMd = `\n## Files (${items.length}${tree.truncated || items.length > MAX ? ", partial" : ""})\n\n\`\`\`\n${lines.join("\n")}${items.length > MAX ? `\n… ${items.length - MAX} more` : ""}\n\`\`\``;
    }
    const readmeMd = readme ? `\n\n## README\n\n${readme.text}` : "\n\n(no README)";
    const t = truncate(meta.join("\n") + readmeMd + "\n" + treeMd, maxChars);
    return { title: `${r.full_name}${r.description ? ` – ${r.description}` : ""}`, mime: "text/markdown", content: t.text, truncated: t.truncated };
  }

  async function resolveIssue(owner: string, repo: string, n: number, cred: Cred, maxChars: number, signal?: AbortSignal) {
    const issue = await json<any>(`/repos/${owner}/${repo}/issues/${n}`, cred, signal);
    const isPull = Boolean(issue.pull_request);
    const [comments, pr] = await Promise.all([
      issue.comments > 0 ? json<any[]>(`/repos/${owner}/${repo}/issues/${n}/comments?per_page=100`, cred, signal).catch(() => []) : Promise.resolve([]),
      isPull ? json<any>(`/repos/${owner}/${repo}/pulls/${n}`, cred, signal).catch(() => null) : Promise.resolve(null),
    ]);
    const out: string[] = [];
    out.push(`# ${isPull ? "PR" : "Issue"} #${n}: ${issue.title}`);
    const state = pr?.merged ? "merged" : issue.state;
    out.push(`\n- Repo: ${owner}/${repo}\n- State: ${state}${issue.state_reason ? ` (${issue.state_reason})` : ""}\n- Author: @${issue.user?.login}\n- Created: ${issue.created_at}${issue.closed_at ? `\n- Closed: ${issue.closed_at}` : ""}`);
    if (issue.labels?.length) out.push(`- Labels: ${issue.labels.map((l: any) => (typeof l === "string" ? l : l.name)).join(", ")}`);
    if (issue.assignees?.length) out.push(`- Assignees: ${issue.assignees.map((a: any) => "@" + a.login).join(", ")}`);
    if (pr) out.push(`- Branch: ${pr.head?.label} → ${pr.base?.label}\n- Changes: +${pr.additions} −${pr.deletions} in ${pr.changed_files} files, ${pr.commits} commits${pr.draft ? "\n- Draft" : ""}`);
    out.push(`\n${issue.body?.trim() || "_(no description)_"}`);
    if (comments.length) {
      out.push(`\n## Comments (${comments.length}${issue.comments > comments.length ? ` of ${issue.comments}` : ""})`);
      for (const c of comments) out.push(`\n### @${c.user?.login} – ${c.created_at}\n\n${c.body ?? ""}`);
    }
    let head = out.join("\n");
    if (isPull) {
      try {
        const diff = await text(`/repos/${owner}/${repo}/pulls/${n}`, cred, "application/vnd.github.diff", signal);
        const budget = Math.max(4000, Math.min(Math.floor(maxChars * 0.6), maxChars - head.length - 200));
        const d = truncate(diff.text, budget);
        head += `\n\n## Diff\n\n\`\`\`diff\n${d.text}\n\`\`\``;
      } catch (e) {
        head += `\n\n(diff unavailable: ${(e as Error).message})`;
      }
    }
    const t = truncate(head, maxChars);
    return { title: `${isPull ? "PR" : "Issue"} #${n}: ${issue.title} · ${owner}/${repo}`, mime: "text/markdown", content: t.text, truncated: t.truncated };
  }

  async function resolveCommit(owner: string, repo: string, sha: string, cred: Cred, maxChars: number, signal?: AbortSignal) {
    const c = await json<any>(`/repos/${owner}/${repo}/commits/${sha}`, cred, signal);
    const head = [
      `# Commit ${String(c.sha).slice(0, 10)} – ${owner}/${repo}`,
      `\n- Author: ${c.commit?.author?.name} <${c.commit?.author?.email}> (${c.commit?.author?.date})`,
      `- Changes: +${c.stats?.additions ?? 0} −${c.stats?.deletions ?? 0} in ${c.files?.length ?? 0} files`,
      `\n${c.commit?.message ?? ""}`,
    ].join("\n");
    let diffMd = "";
    try {
      const diff = await text(`/repos/${owner}/${repo}/commits/${sha}`, cred, "application/vnd.github.diff", signal);
      diffMd = `\n\n## Diff\n\n\`\`\`diff\n${truncate(diff.text, Math.max(4000, maxChars - head.length - 200)).text}\n\`\`\``;
    } catch {
      /* optional */
    }
    const t = truncate(head + diffMd, maxChars);
    const firstLine = String(c.commit?.message ?? "").split("\n")[0];
    return { title: `${firstLine} · ${owner}/${repo}@${String(c.sha).slice(0, 7)}`, mime: "text/markdown", content: t.text, truncated: t.truncated };
  }

  async function resolveGist(id: string, cred: Cred, maxChars: number, signal?: AbortSignal) {
    const g = await json<any>(`/gists/${id}`, cred, signal);
    const files = Object.values(g.files ?? {}) as any[];
    const parts: string[] = [`# Gist ${g.description || id}`, `\n- Owner: @${g.owner?.login ?? "anonymous"}\n- Files: ${files.length}\n- Updated: ${g.updated_at}`];
    for (const f of files) {
      let content: string = f.content ?? "";
      if (f.truncated && f.raw_url) {
        try {
          content = (await text(f.raw_url, cred, "*/*", signal)).text;
        } catch {
          /* keep truncated */
        }
      }
      parts.push(`\n## ${f.filename}\n\n${fileBody(f.filename, content).content}`);
    }
    const t = truncate(parts.join("\n"), maxChars);
    return { title: g.description || files[0]?.filename || `gist ${id}`, mime: "text/markdown", content: t.text, truncated: t.truncated };
  }

  async function resolveRaw(url: string, cred: Cred, maxChars: number, signal?: AbortSignal) {
    const res = await api(url, cred, { accept: "*/*", signal });
    const path = new URL(url).pathname;
    const name = decodeSeg(path.split("/").pop() ?? path);
    if (looksBinary(res.bytes)) {
      return { title: name, mime: (mimeLookup(path) || "application/octet-stream") as string, content: `Binary file ${name} (${formatBytes(res.bytes.length)})\n- URL: ${url}`, truncated: false };
    }
    const body = fileBody(path, decodeText(res.bytes, res.charset ?? "utf-8"));
    const t = truncate(body.content, maxChars);
    return { title: name, mime: body.mime, content: t.text, truncated: t.truncated || res.truncatedBytes };
  }

  // ── credentials ────────────────────────────────────────────

  function credentials(preferConnectorId?: ID): Cred[] {
    const list = ctx.repos.connectors.list().filter((c) => c.kind === "github" && c.enabled);
    list.sort((a, b) => (a.id === preferConnectorId ? -1 : b.id === preferConnectorId ? 1 : a.createdAt - b.createdAt));
    const creds: Cred[] = [];
    for (const c of list) {
      const token = ctx.secrets.get(`connector:${c.id}`);
      if (token) creds.push({ connector: c, token });
    }
    creds.push({ connector: null, token: null });
    return creds;
  }

  function markStatus(c: Connector, status: Connector["status"], statusMessage?: string) {
    if (c.status === status && c.statusMessage === statusMessage) return;
    try {
      const updated = ctx.repos.connectors.update(c.id, { status, statusMessage });
      ctx.bus.emit("connector.updated", updated);
    } catch {
      /* connector removed concurrently */
    }
  }

  return {
    canHandle(url) {
      try {
        const h = new URL(url).hostname.toLowerCase();
        return h === "github.com" || h === "www.github.com" || h === "gist.github.com" || h === "raw.githubusercontent.com" || h === "gist.githubusercontent.com";
      } catch {
        return false;
      }
    },

    async resolve(url, { preferConnectorId, maxChars, signal }) {
      const target = parseGithubUrl(url);
      if (!target) return null;
      const tried: string[] = [];
      let lastErr: unknown = null;
      for (const cred of credentials(preferConnectorId)) {
        tried.push(cred.connector ? cred.connector.email ?? cred.connector.label : "anonymous");
        try {
          let r: { title: string; mime: string; content: string; truncated: boolean };
          switch (target.type) {
            case "repo":
              r = await resolveRepo(target.owner, target.repo, cred, maxChars, signal);
              break;
            case "blob":
            case "tree":
              r = await resolveContents(target.owner, target.repo, target.rest, cred, maxChars, signal);
              break;
            case "issue":
              r = await resolveIssue(target.owner, target.repo, target.number, cred, maxChars, signal);
              break;
            case "commit":
              r = await resolveCommit(target.owner, target.repo, target.sha, cred, maxChars, signal);
              break;
            case "gist":
              r = await resolveGist(target.id, cred, maxChars, signal);
              break;
            case "raw":
              r = await resolveRaw(target.url, cred, maxChars, signal);
              break;
          }
          if (cred.connector) markStatus(cred.connector, "connected");
          return {
            url,
            title: r.title,
            mime: r.mime,
            content: r.content,
            truncated: r.truncated,
            via: cred.connector ? { connectorId: cred.connector.id, email: cred.connector.email, method: "github" } : { method: "github" },
          };
        } catch (e) {
          lastErr = e;
          if (e instanceof HttpError) {
            if (e.status === 401 && cred.connector) markStatus(cred.connector, "error", "Token rejected by GitHub (expired or revoked)");
            if (e.status === 401 || e.status === 403 || e.status === 404) continue;
          }
          throw new RpcError("fetch_failed", `GitHub: ${(e as Error).message}`);
        }
      }
      const status = lastErr instanceof HttpError ? lastErr.status : 0;
      const msg = (lastErr as Error)?.message ?? "unknown error";
      throw new RpcError(
        "no_access",
        status === 404
          ? `GitHub: ${url} not found or private – no connected GitHub account has access (tried: ${tried.join(", ")})`
          : `GitHub: cannot read ${url}: ${msg} (tried: ${tried.join(", ")})`,
      );
    },

    async add({ token, label }) {
      const tok = (token ?? "").trim();
      if (!tok) throw new RpcError("bad_request", "GitHub token is required");
      let res;
      try {
        res = await api("/user", { connector: null, token: tok });
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) throw new RpcError("invalid_token", "GitHub rejected this token (401 Bad credentials)");
        throw new RpcError("github_error", `Could not validate the token: ${(e as Error).message}`);
      }
      const user = JSON.parse(decodeText(res.bytes, "utf-8")) as { login: string; email?: string | null; name?: string | null };
      const scopesHeader = res.headers.get("x-oauth-scopes");
      const scopes = scopesHeader ? scopesHeader.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const email = user.email || user.login;
      const finalLabel = label?.trim() || user.login;
      const existing = ctx.repos.connectors.list().find((c) => c.kind === "github" && (c.email === email || c.config?.login === user.login));
      let conn: Connector;
      if (existing) {
        ctx.secrets.set(`connector:${existing.id}`, tok);
        conn = ctx.repos.connectors.update(existing.id, {
          label: finalLabel,
          email,
          scopes,
          status: "connected",
          statusMessage: undefined,
          enabled: true,
          config: { ...(existing.config ?? {}), login: user.login, name: user.name ?? undefined },
        });
      } else {
        conn = ctx.repos.connectors.create({
          kind: "github",
          label: finalLabel,
          email,
          scopes,
          status: "connected",
          enabled: true,
          config: { login: user.login, name: user.name ?? undefined },
        });
        ctx.secrets.set(`connector:${conn.id}`, tok);
      }
      ctx.bus.emit("connector.updated", conn);
      ctx.log.info(`github connector added for ${user.login}`);
      return conn;
    },
  };
}
