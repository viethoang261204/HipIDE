/**
 * Multi-account Google connector.
 *
 * - OAuth (PKCE, offline access) for any number of Google accounts; each account becomes a
 *   Connector {kind:"google"} with its tokens in ctx.secrets "connector:<id>".
 * - resolve(url): tries every connected account (preferred first) until one can read the file,
 *   then converts Docs → markdown, Sheets → markdown tables, Slides → text, folders → listing,
 *   text files → text, PDFs / Office files → extracted text. Falls back to unauthenticated
 *   "anyone with the link" export URLs before failing with RpcError("no_access").
 * - Tools: gdrive_search, gdrive_read.
 */
import { OAuth2Client, CodeChallengeMethod, type Credentials } from "google-auth-library";
import type { Connector, ID, ResolvedLink } from "@hipide/shared";
import { RpcError, type AppContext } from "../../core/context.ts";
import type { GoogleConnector } from "./types.ts";
import { parseGoogleUrl, parseUrlOrId, type ParsedGoogleLink } from "./url.ts";
import { extractOfficeText, extractPdfText, htmlToText, officeKind, parseCsv, printableRatio, toMarkdownTable } from "./extract.ts";

export type { GoogleConnector } from "./types.ts";
export { parseGoogleUrl } from "./url.ts";

const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/drive.readonly",
];
const CALLBACK_PATH = "/api/oauth/google/callback";
const CLIENT_SECRET_KEY = "google:oauth-client";
const STATE_TTL_MS = 15 * 60 * 1000;
const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4";
const META_FIELDS = "id,name,mimeType,size,owners(emailAddress,displayName),webViewLink,modifiedTime,resourceKey,shortcutDetails(targetId,targetMimeType,targetResourceKey),capabilities(canDownload)";
const MAX_SHEETS = 10;
const MAX_SHEET_ROWS = 200;
const MAX_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 45_000;

const MIME = {
  folder: "application/vnd.google-apps.folder",
  doc: "application/vnd.google-apps.document",
  sheet: "application/vnd.google-apps.spreadsheet",
  slides: "application/vnd.google-apps.presentation",
  drawing: "application/vnd.google-apps.drawing",
  form: "application/vnd.google-apps.form",
  script: "application/vnd.google-apps.script",
  shortcut: "application/vnd.google-apps.shortcut",
  site: "application/vnd.google-apps.site",
  jam: "application/vnd.google-apps.jam",
  map: "application/vnd.google-apps.map",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  owners?: Array<{ emailAddress?: string; displayName?: string }>;
  webViewLink?: string;
  modifiedTime?: string;
  resourceKey?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string; targetResourceKey?: string };
  capabilities?: { canDownload?: boolean };
}

interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

interface PendingAuth {
  verifier: string;
  createdAt: number;
}

interface Fetched {
  title: string;
  mime: string;
  content: string;
}

// ───────────────────────── small helpers ─────────────────────────

function httpStatus(err: unknown): number | undefined {
  const e = err as { status?: unknown; code?: unknown; response?: { status?: number } };
  if (typeof e?.response?.status === "number") return e.response.status;
  if (typeof e?.status === "number") return e.status;
  if (typeof e?.code === "number") return e.code;
  if (typeof e?.code === "string" && /^\d{3}$/.test(e.code)) return Number(e.code);
  return undefined;
}

function isInvalidGrant(err: unknown): boolean {
  const e = err as { message?: string; response?: { data?: { error?: unknown } } };
  return e?.response?.data?.error === "invalid_grant" || /invalid_grant/i.test(String(e?.message ?? ""));
}

function errMessage(err: unknown): string {
  const e = err as { message?: string; response?: { data?: { error?: { message?: string } | string; error_description?: string } } };
  const d = e?.response?.data;
  if (d && typeof d === "object") {
    if (typeof d.error === "object" && d.error?.message) return d.error.message;
    if (typeof d.error_description === "string") return d.error_description;
  }
  return String(e?.message ?? err);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function driveQueryEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function isTextLike(mime: string, name: string): boolean {
  if (mime.startsWith("text/")) return true;
  if (/(json|xml|javascript|ecmascript|typescript|yaml|toml|csv|x-sh|x-python|sql|markdown|x-httpd-php|graphql|x-tex)/i.test(mime)) return true;
  return /\.(txt|md|markdown|mdx|csv|tsv|json|jsonc|ya?ml|toml|ini|cfg|conf|env|xml|html?|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|bat|sql|graphql|gql|vue|svelte|lua|r|dart|scala|log|tex|rst|srt|vtt|gradle|dockerfile|makefile)$/i.test(name);
}

function folderLink(f: DriveFile): string {
  return f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`;
}

function typeLabel(mime: string): string {
  const map: Record<string, string> = {
    [MIME.folder]: "folder",
    [MIME.doc]: "Google Doc",
    [MIME.sheet]: "Google Sheet",
    [MIME.slides]: "Google Slides",
    [MIME.drawing]: "Google Drawing",
    [MIME.form]: "Google Form",
    [MIME.shortcut]: "shortcut",
    [MIME.pdf]: "PDF",
  };
  return map[mime] ?? mime;
}

function callbackPage(ok: boolean, title: string, detail: string, payload: Record<string, unknown>): string {
  const color = ok ? "#22c55e" : "#ef4444";
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>HipIDE – Google</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  html,body{margin:0;height:100%;background:#0b0d12;color:#e6e8ee;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  .wrap{height:100%;display:flex;align-items:center;justify-content:center}
  .card{background:#12151c;border:1px solid #232836;border-radius:12px;padding:28px 32px;max-width:460px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.4)}
  .dot{width:44px;height:44px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;background:${color}22;color:${color};font-size:22px}
  h1{font-size:16px;margin:0 0 6px} p{margin:0;color:#9aa3b2}
</style></head>
<body><div class="wrap"><div class="card">
<div class="dot">${ok ? "&#10003;" : "!"}</div>
<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>
</div></div>
<script>
  (function(){
    var msg = ${JSON.stringify({ source: "hipide", type: "google-oauth", ...payload }).replace(/</g, "\\u003c")};
    try { if (window.opener) window.opener.postMessage(msg, "*"); } catch (e) {}
    ${ok ? "setTimeout(function(){ try { window.close(); } catch (e) {} }, 1500);" : ""}
  })();
</script>
</body></html>`;
}

// ───────────────────────── factory ─────────────────────────

export function createGoogleConnector(ctx: AppContext): GoogleConnector {
  const redirectUri = `${ctx.config.publicUrl.replace(/\/+$/, "")}${CALLBACK_PATH}`;
  const pending = new Map<string, PendingAuth>();
  const clients = new Map<ID, OAuth2Client>();

  // ── OAuth client config ──
  function readClientConfig(): OAuthClientConfig | null {
    const raw = ctx.secrets.get(CLIENT_SECRET_KEY);
    if (raw) {
      try {
        const c = JSON.parse(raw) as Partial<OAuthClientConfig>;
        if (c.clientId && c.clientSecret) return { clientId: c.clientId, clientSecret: c.clientSecret };
      } catch {
        /* fallthrough to env */
      }
    }
    const id = process.env.GOOGLE_CLIENT_ID;
    const secret = process.env.GOOGLE_CLIENT_SECRET;
    if (id && secret) return { clientId: id, clientSecret: secret };
    return null;
  }

  function newOAuthClient(): OAuth2Client {
    const cfg = readClientConfig();
    if (!cfg) {
      throw new RpcError(
        "google_not_configured",
        "Chưa cấu hình Google OAuth client. Vào Settings → Connectors → Google và nhập Client ID / Client Secret (hoặc đặt biến môi trường GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).",
      );
    }
    return new OAuth2Client({ clientId: cfg.clientId, clientSecret: cfg.clientSecret, redirectUri });
  }

  function configInfo() {
    return { configured: readClientConfig() !== null, redirectUri };
  }

  // ── connectors / tokens ──
  function googleConnectors(): Connector[] {
    return ctx.repos.connectors.list().filter((c) => c.kind === "google");
  }

  function readTokens(id: ID): Credentials | null {
    const raw = ctx.secrets.get(`connector:${id}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Credentials;
    } catch {
      return null;
    }
  }

  function writeTokens(id: ID, tokens: Credentials): void {
    ctx.secrets.set(`connector:${id}`, JSON.stringify(tokens));
  }

  function setStatus(id: ID, status: Connector["status"], statusMessage?: string): void {
    const cur = ctx.repos.connectors.get(id);
    if (!cur) return;
    if (cur.status === status && (cur.statusMessage ?? undefined) === statusMessage) return;
    try {
      const updated = ctx.repos.connectors.update(id, { status, statusMessage });
      ctx.bus.emit("connector.updated", updated);
    } catch (err) {
      ctx.log.warn(`[google] failed to update connector status: ${errMessage(err)}`);
    }
  }

  function markNeedsReconnect(c: Connector): void {
    clients.delete(c.id);
    setStatus(c.id, "error", "re-connect needed");
    ctx.log.warn(`[google] refresh token for ${c.email ?? c.id} is no longer valid (invalid_grant)`);
  }

  function clientFor(c: Connector): OAuth2Client | null {
    const cached = clients.get(c.id);
    if (cached) return cached;
    const tokens = readTokens(c.id);
    if (!tokens || (!tokens.refresh_token && !tokens.access_token)) return null;
    let client: OAuth2Client;
    try {
      client = newOAuthClient();
    } catch {
      return null;
    }
    client.setCredentials(tokens);
    client.on("tokens", (fresh) => {
      try {
        const prev = readTokens(c.id) ?? {};
        const merged: Credentials = { ...prev, ...fresh };
        if (!fresh.refresh_token && prev.refresh_token) merged.refresh_token = prev.refresh_token;
        writeTokens(c.id, merged);
      } catch (err) {
        ctx.log.warn(`[google] could not persist refreshed tokens: ${errMessage(err)}`);
      }
    });
    clients.set(c.id, client);
    return client;
  }

  /** Authenticated request. Throws gaxios errors (with .status) on failure. */
  async function gReq<T>(
    client: OAuth2Client,
    url: string,
    opts: { params?: Record<string, unknown>; responseType?: "json" | "text" | "arraybuffer"; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<{ data: T; headers: Headers | Record<string, string> }> {
    const res = await client.request<T>({
      url,
      method: "GET",
      params: opts.params,
      responseType: opts.responseType ?? "json",
      headers: opts.headers,
      signal: opts.signal,
      timeout: REQUEST_TIMEOUT_MS,
      retry: false,
    });
    return { data: res.data, headers: res.headers as unknown as Headers };
  }

  function rkHeaders(id: string, rk?: string): Record<string, string> | undefined {
    return rk ? { "X-Goog-Drive-Resource-Keys": `${id}/${rk}` } : undefined;
  }

  async function getMeta(client: OAuth2Client, id: string, rk: string | undefined, signal?: AbortSignal): Promise<DriveFile> {
    const { data } = await gReq<DriveFile>(client, `${DRIVE}/files/${encodeURIComponent(id)}`, {
      params: { fields: META_FIELDS, supportsAllDrives: true },
      headers: rkHeaders(id, rk),
      signal,
    });
    return data;
  }

  async function exportText(client: OAuth2Client, f: DriveFile, mime: string, rk?: string, signal?: AbortSignal): Promise<string> {
    const { data } = await gReq<string>(client, `${DRIVE}/files/${encodeURIComponent(f.id)}/export`, {
      params: { mimeType: mime, supportsAllDrives: true },
      responseType: "text",
      headers: rkHeaders(f.id, rk),
      signal,
    });
    return typeof data === "string" ? data : String(data ?? "");
  }

  async function exportBytes(client: OAuth2Client, f: DriveFile, mime: string, rk?: string, signal?: AbortSignal): Promise<Buffer> {
    const { data } = await gReq<ArrayBuffer>(client, `${DRIVE}/files/${encodeURIComponent(f.id)}/export`, {
      params: { mimeType: mime, supportsAllDrives: true },
      responseType: "arraybuffer",
      headers: rkHeaders(f.id, rk),
      signal,
    });
    return Buffer.from(data);
  }

  async function download(client: OAuth2Client, f: DriveFile, rk?: string, signal?: AbortSignal): Promise<Buffer> {
    const { data } = await gReq<ArrayBuffer>(client, `${DRIVE}/files/${encodeURIComponent(f.id)}`, {
      params: { alt: "media", supportsAllDrives: true, acknowledgeAbuse: false },
      responseType: "arraybuffer",
      headers: rkHeaders(f.id, rk),
      signal,
    });
    return Buffer.from(data);
  }

  // ── content conversion ──
  async function sheetContent(client: OAuth2Client, f: DriveFile, link: ParsedGoogleLink, rk?: string, signal?: AbortSignal): Promise<string> {
    // 1) Sheets API (needs the Sheets API enabled in the Cloud project; drive.readonly scope is accepted)
    try {
      const { data: meta } = await gReq<{ sheets?: Array<{ properties?: { sheetId?: number; title?: string; hidden?: boolean } }> }>(
        client,
        `${SHEETS}/spreadsheets/${encodeURIComponent(f.id)}`,
        { params: { fields: "sheets.properties(sheetId,title,hidden)" }, headers: rkHeaders(f.id, rk), signal },
      );
      let sheets = (meta.sheets ?? []).map((s) => s.properties ?? {}).filter((p) => p.title);
      const wanted = link.gid ? sheets.find((p) => String(p.sheetId) === link.gid) : undefined;
      sheets = sheets.filter((p) => !p.hidden || p === wanted);
      if (wanted) sheets = [wanted, ...sheets.filter((p) => p !== wanted)];
      const picked = sheets.slice(0, MAX_SHEETS);
      if (picked.length) {
        const qs = new URLSearchParams();
        for (const p of picked) qs.append("ranges", `'${p.title!.replace(/'/g, "''")}'!1:${MAX_SHEET_ROWS + 1}`);
        qs.set("valueRenderOption", "FORMATTED_VALUE");
        qs.set("majorDimension", "ROWS");
        const { data } = await gReq<{ valueRanges?: Array<{ values?: unknown[][] }> }>(
          client,
          `${SHEETS}/spreadsheets/${encodeURIComponent(f.id)}/values:batchGet?${qs.toString()}`,
          { headers: rkHeaders(f.id, rk), signal },
        );
        const parts = picked.map((p, i) => `## ${p.title}\n\n${toMarkdownTable(data.valueRanges?.[i]?.values ?? [], { maxRows: MAX_SHEET_ROWS })}`);
        let out = parts.join("\n\n");
        if (sheets.length > picked.length) out += `\n\n_… ${sheets.length - picked.length} sheet nữa không hiển thị._`;
        return out;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (isInvalidGrant(err)) throw err;
      ctx.log.debug(`[google] Sheets API unavailable for ${f.id}, falling back to export: ${errMessage(err)}`);
    }
    // 2) export as xlsx → parse every sheet locally
    try {
      const buf = await exportBytes(client, f, MIME.xlsx, rk, signal);
      const text = extractOfficeText(buf, "xlsx", { maxSheets: MAX_SHEETS, maxRows: MAX_SHEET_ROWS });
      if (text) return text;
    } catch (err) {
      if (signal?.aborted || isInvalidGrant(err)) throw err;
      ctx.log.debug(`[google] xlsx export failed for ${f.id}: ${errMessage(err)}`);
    }
    // 3) CSV (first sheet, or the gid from the link)
    let csv: string;
    if (link.gid) {
      const { data } = await gReq<string>(client, `https://docs.google.com/spreadsheets/d/${encodeURIComponent(f.id)}/export`, {
        params: { format: "csv", gid: link.gid },
        responseType: "text",
        headers: rkHeaders(f.id, rk),
        signal,
      });
      csv = String(data ?? "");
    } else csv = await exportText(client, f, "text/csv", rk, signal);
    return toMarkdownTable(parseCsv(csv, MAX_SHEET_ROWS + 1), { maxRows: MAX_SHEET_ROWS });
  }

  async function folderContent(client: OAuth2Client, f: DriveFile, rk?: string, signal?: AbortSignal): Promise<string> {
    const items: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const { data } = await gReq<{ files?: DriveFile[]; nextPageToken?: string }>(client, `${DRIVE}/files`, {
        params: {
          q: `'${driveQueryEscape(f.id)}' in parents and trashed = false`,
          fields: "nextPageToken,files(id,name,mimeType,size,webViewLink,modifiedTime)",
          pageSize: 200,
          orderBy: "folder,name",
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          pageToken,
        },
        headers: rkHeaders(f.id, rk),
        signal,
      });
      items.push(...(data.files ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken && items.length < 1000);
    if (!items.length) return "_(thư mục trống)_";
    const lines = items.map((it) => {
      const size = it.size ? ` · ${Math.round(Number(it.size) / 1024)} KB` : "";
      const mod = it.modifiedTime ? ` · ${it.modifiedTime.slice(0, 10)}` : "";
      return `- [${it.name}](${folderLink(it)}) — ${typeLabel(it.mimeType)}${size}${mod}`;
    });
    if (pageToken) lines.push(`- … (còn nữa, chỉ hiển thị ${items.length} mục đầu)`);
    return `Thư mục có ${items.length} mục:\n\n${lines.join("\n")}`;
  }

  async function binaryContent(client: OAuth2Client, f: DriveFile, rk?: string, signal?: AbortSignal): Promise<string> {
    const size = Number(f.size ?? 0);
    const note = (why: string) =>
      `_(File nhị phân “${f.name}” – ${typeLabel(f.mimeType)}${size ? `, ${Math.round(size / 1024)} KB` : ""}. ${why} Mở trực tiếp: ${folderLink(f)})_`;
    if (f.capabilities?.canDownload === false) return note("Chủ sở hữu đã tắt quyền tải xuống nên không đọc được nội dung.");
    if (size > MAX_DOWNLOAD_BYTES) return note("File quá lớn để trích xuất nội dung.");
    const kind = officeKind(f.mimeType, f.name);
    if (f.mimeType === MIME.pdf || /\.pdf$/i.test(f.name)) {
      const buf = await download(client, f, rk, signal);
      const text = extractPdfText(buf);
      return text ?? note("Không trích xuất được chữ từ PDF này (có thể là bản scan hoặc dùng font nhúng đặc biệt).");
    }
    if (kind) {
      const buf = await download(client, f, rk, signal);
      const text = extractOfficeText(buf, kind, { maxSheets: MAX_SHEETS, maxRows: MAX_SHEET_ROWS });
      return text ?? note("Không đọc được nội dung file Office này.");
    }
    if (f.mimeType.startsWith("image/") || f.mimeType.startsWith("video/") || f.mimeType.startsWith("audio/")) {
      return note("Nội dung là media, không có chữ để trích xuất.");
    }
    // unknown type: sniff the bytes, accept if it looks like text
    if (size && size <= 2 * 1024 * 1024) {
      const buf = await download(client, f, rk, signal);
      const text = buf.toString("utf8");
      if (printableRatio(text.slice(0, 4000)) > 0.95) return text;
    }
    return note("Định dạng này không hỗ trợ trích xuất chữ.");
  }

  async function fetchContent(client: OAuth2Client, f0: DriveFile, link: ParsedGoogleLink, signal?: AbortSignal): Promise<Fetched> {
    let f = f0;
    let rk = link.resourceKey ?? f.resourceKey;
    if (f.mimeType === MIME.shortcut && f.shortcutDetails?.targetId) {
      rk = f.shortcutDetails.targetResourceKey;
      f = await getMeta(client, f.shortcutDetails.targetId, rk, signal);
    }
    const result = (content: string): Fetched => ({ title: f.name, mime: f.mimeType, content });
    switch (f.mimeType) {
      case MIME.doc: {
        try {
          return result(await exportText(client, f, "text/markdown", rk, signal));
        } catch (err) {
          if (signal?.aborted || isInvalidGrant(err)) throw err;
          return result(await exportText(client, f, "text/plain", rk, signal));
        }
      }
      case MIME.sheet:
        return result(await sheetContent(client, f, link, rk, signal));
      case MIME.slides: {
        const text = await exportText(client, f, "text/plain", rk, signal);
        return result(text);
      }
      case MIME.drawing:
        return result(`_(Google Drawing “${f.name}” là hình vẽ, không có nội dung chữ để đọc. Mở: ${folderLink(f)})_`);
      case MIME.form:
        return result(`_(Google Form “${f.name}”: Drive API không cho phép xuất nội dung form. Mở: ${folderLink(f)})_`);
      case MIME.script: {
        const json = await exportText(client, f, "application/vnd.google-apps.script+json", rk, signal);
        return result("```json\n" + json + "\n```");
      }
      case MIME.folder:
        return result(await folderContent(client, f, rk, signal));
      default:
        break;
    }
    if (f.mimeType.startsWith("application/vnd.google-apps.")) {
      // other native types (sites, jam, map, ...): try plain text export, else note
      try {
        return result(await exportText(client, f, "text/plain", rk, signal));
      } catch (err) {
        if (signal?.aborted || isInvalidGrant(err)) throw err;
        return result(`_(Loại file Google “${typeLabel(f.mimeType)}” không xuất được dạng chữ. Mở: ${folderLink(f)})_`);
      }
    }
    if (isTextLike(f.mimeType, f.name) && Number(f.size ?? 0) <= MAX_DOWNLOAD_BYTES) {
      const buf = await download(client, f, rk, signal);
      return result(buf.toString("utf8"));
    }
    return result(await binaryContent(client, f, rk, signal));
  }

  // ── public ("anyone with the link") fallback ──
  async function publicFetch(link: ParsedGoogleLink, signal?: AbortSignal): Promise<Fetched | null> {
    const id = encodeURIComponent(link.id);
    const candidates: Array<{ url: string; mime: string; title: string; kind: "text" | "csv" | "html" | "bytes" }> = [];
    if (link.published) {
      const u = new URL(link.url);
      candidates.push({ url: u.toString(), mime: "text/html", title: "Published Google document", kind: "html" });
    } else if (link.kind === "document") {
      candidates.push({ url: `https://docs.google.com/document/d/${id}/export?format=md`, mime: MIME.doc, title: "Google Doc", kind: "text" });
      candidates.push({ url: `https://docs.google.com/document/d/${id}/export?format=txt`, mime: MIME.doc, title: "Google Doc", kind: "text" });
    } else if (link.kind === "spreadsheets") {
      const gid = link.gid ? `&gid=${encodeURIComponent(link.gid)}` : "";
      candidates.push({ url: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid}`, mime: MIME.sheet, title: "Google Sheet", kind: "csv" });
    } else if (link.kind === "presentation") {
      candidates.push({ url: `https://docs.google.com/presentation/d/${id}/export/txt`, mime: MIME.slides, title: "Google Slides", kind: "text" });
    } else if (link.kind === "file" || link.kind === "unknown") {
      // could be any type: try native exports first, then raw download
      candidates.push({ url: `https://docs.google.com/document/d/${id}/export?format=txt`, mime: MIME.doc, title: "Google Doc", kind: "text" });
      candidates.push({ url: `https://drive.google.com/uc?export=download&id=${id}`, mime: "application/octet-stream", title: "Drive file", kind: "bytes" });
    }
    for (const c of candidates) {
      try {
        const headers: Record<string, string> = { "User-Agent": "Mozilla/5.0 (HipIDE link reader)" };
        if (link.resourceKey) headers["X-Goog-Drive-Resource-Keys"] = `${link.id}/${link.resourceKey}`;
        const res = await fetch(c.url, { redirect: "follow", headers, signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!res.ok) continue;
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        const finalHost = new URL(res.url || c.url).hostname;
        if (finalHost === "accounts.google.com") continue; // redirected to login → not public
        const disp = res.headers.get("content-disposition") ?? "";
        const fname = decodeURIComponent(disp.match(/filename\*=UTF-8''([^;]+)/i)?.[1] ?? disp.match(/filename="([^"]+)"/i)?.[1] ?? "");
        const title = fname ? fname.replace(/\.(txt|csv|md)$/i, "") : c.title;
        if (c.kind === "html") {
          if (!ct.includes("html")) continue;
          const html = await res.text();
          const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
          return { title: t || c.title, mime: c.mime, content: htmlToText(html) };
        }
        if (ct.includes("text/html")) continue; // login page / virus-scan interstitial / error page
        const buf = Buffer.from(await res.arrayBuffer());
        if (c.kind === "csv") return { title, mime: c.mime, content: toMarkdownTable(parseCsv(buf.toString("utf8"), MAX_SHEET_ROWS + 1), { maxRows: MAX_SHEET_ROWS }) };
        if (c.kind === "text") return { title, mime: c.mime, content: buf.toString("utf8") };
        // raw bytes
        const mime = ct.split(";")[0]!.trim() || c.mime;
        const name = fname || "file";
        if (mime === MIME.pdf || /\.pdf$/i.test(name)) {
          const text = extractPdfText(buf);
          return { title: name, mime, content: text ?? `_(PDF “${name}”: không trích xuất được chữ.)_` };
        }
        const ok = officeKind(mime, name);
        if (ok) {
          const text = extractOfficeText(buf, ok, { maxSheets: MAX_SHEETS, maxRows: MAX_SHEET_ROWS });
          if (text) return { title: name, mime, content: text };
        }
        const asText = buf.toString("utf8");
        if (isTextLike(mime, name) || printableRatio(asText.slice(0, 4000)) > 0.95) return { title: name, mime, content: asText };
        return { title: name, mime, content: `_(File nhị phân “${name}” (${mime}, ${Math.round(buf.length / 1024)} KB) – không có nội dung chữ để đọc.)_` };
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    return null;
  }

  // ── account ordering ──
  function orderedAccounts(prefer?: ID | string): Connector[] {
    const all = googleConnectors().filter((c) => c.enabled);
    if (!prefer) return all;
    const p = prefer.toLowerCase();
    const first = all.filter((c) => c.id === prefer || c.email?.toLowerCase() === p || c.label.toLowerCase() === p);
    return [...first, ...all.filter((c) => !first.includes(c))];
  }

  function finish(url: string, fetched: Fetched, maxChars: number, via: ResolvedLink["via"]): ResolvedLink {
    const max = Math.max(1, Math.floor(maxChars));
    const truncated = fetched.content.length > max;
    return {
      url,
      title: fetched.title,
      mime: fetched.mime,
      content: truncated ? fetched.content.slice(0, max) : fetched.content,
      truncated,
      via,
    };
  }

  async function resolveParsed(
    url: string,
    link: ParsedGoogleLink,
    opts: { preferConnectorId?: ID | string; maxChars: number; signal?: AbortSignal; onlyPreferred?: boolean },
  ): Promise<ResolvedLink> {
    const tried: string[] = [];
    const notes: string[] = [];
    if (!link.published) {
      let accounts = orderedAccounts(opts.preferConnectorId);
      if (opts.onlyPreferred && opts.preferConnectorId) accounts = accounts.slice(0, 1);
      for (const acc of accounts) {
        const name = acc.email ?? acc.label;
        const client = clientFor(acc);
        if (!client) {
          tried.push(`${name} (chưa có token)`);
          continue;
        }
        tried.push(name);
        let meta: DriveFile;
        try {
          meta = await getMeta(client, link.id, link.resourceKey, opts.signal);
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          if (isInvalidGrant(err)) {
            markNeedsReconnect(acc);
            tried[tried.length - 1] = `${name} (cần kết nối lại)`;
            continue;
          }
          const st = httpStatus(err);
          if (st === 404 || st === 403) continue;
          if (st === 401) {
            notes.push(`${name}: token không hợp lệ`);
            continue;
          }
          notes.push(`${name}: ${errMessage(err)}`);
          continue;
        }
        if (acc.status !== "connected") setStatus(acc.id, "connected", undefined);
        const via = { connectorId: acc.id, email: acc.email ?? acc.label, method: "google" as const };
        try {
          const fetched = await fetchContent(client, meta, link, opts.signal);
          return finish(url, fetched, opts.maxChars, via);
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          if (isInvalidGrant(err)) {
            markNeedsReconnect(acc);
            continue;
          }
          // account can see the file but content fetch failed (e.g. download restricted / export too large)
          const st = httpStatus(err);
          const why = errMessage(err);
          ctx.log.warn(`[google] content fetch failed for ${link.id} via ${name}: ${why}`);
          if (st === 403 && accounts.length > 1) {
            notes.push(`${name}: ${why}`);
            continue;
          }
          return finish(
            url,
            {
              title: meta.name,
              mime: meta.mimeType,
              content: `_(Tìm thấy “${meta.name}” (${typeLabel(meta.mimeType)}) bằng ${name} nhưng không tải được nội dung: ${why}. Mở: ${folderLink(meta)})_`,
            },
            opts.maxChars,
            via,
          );
        }
      }
    }

    const pub = await publicFetch(link, opts.signal);
    if (pub) return finish(url, pub, opts.maxChars, { method: "google" });

    if (link.published) {
      throw new RpcError("no_access", "Không đọc được trang Google “publish to web” này (link có thể đã bị gỡ xuất bản).");
    }
    if (!tried.length) {
      throw new RpcError(
        "no_access",
        "Link Google này không công khai và chưa có account Google nào được kết nối. Hãy kết nối account có quyền trong Settings → Connectors → Google, hoặc xin quyền truy cập.",
      );
    }
    const extra = notes.length ? ` (${notes.join("; ")})` : "";
    throw new RpcError(
      "no_access",
      `Không account Google nào có quyền đọc link này. Đã thử: ${tried.join(", ")}${extra}. Hãy kết nối account có quyền hoặc xin quyền truy cập.`,
    );
  }

  // ── OAuth flow ──
  function gcPending(): void {
    const now = Date.now();
    for (const [k, v] of pending) if (now - v.createdAt > STATE_TTL_MS) pending.delete(k);
  }

  async function handleCallback(query: Record<string, string | undefined>): Promise<{ ok: boolean; title: string; detail: string; payload: Record<string, unknown> }> {
    gcPending();
    if (query.error) {
      return { ok: false, title: "Đã huỷ kết nối Google", detail: `Google trả về: ${query.error}. Bạn có thể đóng tab này và thử lại.`, payload: { ok: false, error: query.error } };
    }
    const state = query.state ?? "";
    const entry = pending.get(state);
    if (!state || !entry) {
      return { ok: false, title: "Phiên đăng nhập đã hết hạn", detail: "Không tìm thấy phiên OAuth (quá 15 phút hoặc server đã khởi động lại). Hãy bấm “Connect Google” lần nữa.", payload: { ok: false, error: "invalid_state" } };
    }
    pending.delete(state);
    if (!query.code) return { ok: false, title: "Thiếu mã xác thực", detail: "Google không trả về authorization code.", payload: { ok: false, error: "missing_code" } };

    const client = newOAuthClient();
    const { tokens } = await client.getToken({ code: query.code, codeVerifier: entry.verifier, redirect_uri: redirectUri });
    client.setCredentials(tokens);

    let email: string | undefined;
    let name: string | undefined;
    try {
      const { data } = await gReq<{ email?: string; name?: string }>(client, "https://openidconnect.googleapis.com/v1/userinfo");
      email = data.email;
      name = data.name;
    } catch {
      if (tokens.id_token) {
        try {
          const payload = JSON.parse(Buffer.from(tokens.id_token.split(".")[1]!, "base64url").toString("utf8")) as { email?: string; name?: string };
          email = payload.email;
          name = payload.name;
        } catch {
          /* ignore */
        }
      }
    }
    if (!email) throw new Error("Không lấy được email của account Google (thiếu quyền email).");

    const granted = tokens.scope ? tokens.scope.split(/\s+/).filter(Boolean) : SCOPES;
    const hasDrive = granted.some((s) => /drive/.test(s));
    const existing = googleConnectors().find((c) => c.email?.toLowerCase() === email!.toLowerCase());
    let connector: Connector;
    if (existing) {
      const prev = readTokens(existing.id);
      const merged: Credentials = { ...tokens };
      if (!merged.refresh_token && prev?.refresh_token) merged.refresh_token = prev.refresh_token;
      writeTokens(existing.id, merged);
      clients.delete(existing.id);
      connector = ctx.repos.connectors.update(existing.id, {
        status: hasDrive ? "connected" : "error",
        statusMessage: hasDrive ? undefined : "Thiếu quyền Drive – hãy kết nối lại và tick quyền xem Google Drive",
        scopes: granted,
        email,
        enabled: true,
      });
    } else {
      connector = ctx.repos.connectors.create({
        kind: "google",
        label: email,
        email,
        status: hasDrive ? "connected" : "error",
        statusMessage: hasDrive ? undefined : "Thiếu quyền Drive – hãy kết nối lại và tick quyền xem Google Drive",
        scopes: granted,
        config: name ? { name } : undefined,
        enabled: true,
      });
      writeTokens(connector.id, tokens);
    }
    ctx.bus.emit("connector.updated", connector);
    ctx.log.info(`[google] connected account ${email}`);
    if (!hasDrive) {
      return { ok: false, title: `Đã kết nối ${email} nhưng thiếu quyền Drive`, detail: "Hãy kết nối lại và tick ô cho phép xem file Google Drive.", payload: { ok: false, email, connectorId: connector.id, error: "missing_scope" } };
    }
    return { ok: true, title: `Connected ${email}`, detail: "Đã kết nối – bạn có thể đóng tab này.", payload: { ok: true, email, connectorId: connector.id } };
  }

  try {
    ctx.http.get(CALLBACK_PATH, async (req, reply) => {
      let page: string;
      try {
        const r = await handleCallback((req.query ?? {}) as Record<string, string | undefined>);
        page = callbackPage(r.ok, r.title, r.detail, r.payload);
      } catch (err) {
        ctx.log.error(`[google] OAuth callback failed: ${errMessage(err)}`);
        page = callbackPage(false, "Kết nối Google thất bại", errMessage(err), { ok: false, error: "exchange_failed" });
      }
      reply.header("Cache-Control", "no-store").type("text/html; charset=utf-8").send(page);
    });
  } catch (err) {
    ctx.log.error(`[google] could not register OAuth callback route: ${errMessage(err)}`);
  }

  // ── tools ──
  ctx.tools.register({
    name: "gdrive_search",
    description:
      "Search Google Drive files (name and full text) across ALL connected Google accounts. Returns id, name, mime type, owner, link and which account can see it. Use gdrive_read with the id or link to read a file.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to search for in file names and content" },
        account: { type: "string", description: "Optional: only search this account (email or connector id)" },
        limit: { type: "number", description: "Max results per account (default 20, max 100)" },
      },
      required: ["query"],
    },
    readOnly: true,
    category: "connector",
    summarize: (i: { query?: string }) => `Search Google Drive for “${i?.query ?? ""}”`,
    async execute(input: { query?: string; account?: string; limit?: number }, tctx) {
      const query = String(input?.query ?? "").trim();
      if (!query) return { content: "query is required", isError: true };
      const limit = Math.min(100, Math.max(1, Math.floor(Number(input.limit) || 20)));
      let accounts = orderedAccounts(input.account);
      if (input.account) accounts = accounts.slice(0, 1).filter((c) => c.id === input.account || c.email?.toLowerCase() === input.account!.toLowerCase() || c.label.toLowerCase() === input.account!.toLowerCase());
      if (!accounts.length) {
        return {
          content: input.account
            ? `Không tìm thấy account Google “${input.account}”. Accounts đã kết nối: ${googleConnectors().map((c) => c.email ?? c.label).join(", ") || "(không có)"}`
            : "Chưa kết nối account Google nào. Người dùng cần kết nối trong Settings → Connectors → Google.",
          isError: true,
        };
      }
      const q = `(name contains '${driveQueryEscape(query)}' or fullText contains '${driveQueryEscape(query)}') and trashed = false`;
      const seen = new Map<string, { file: DriveFile; accounts: string[] }>();
      const errors: string[] = [];
      await Promise.all(
        accounts.map(async (acc) => {
          const name = acc.email ?? acc.label;
          const client = clientFor(acc);
          if (!client) {
            errors.push(`${name}: chưa có token`);
            return;
          }
          try {
            const { data } = await gReq<{ files?: DriveFile[] }>(client, `${DRIVE}/files`, {
              params: {
                q,
                pageSize: limit,
                fields: "files(id,name,mimeType,owners(emailAddress,displayName),webViewLink,modifiedTime)",
                corpora: "allDrives",
                includeItemsFromAllDrives: true,
                supportsAllDrives: true,
              },
              signal: tctx.signal,
            });
            for (const f of data.files ?? []) {
              const e = seen.get(f.id);
              if (e) e.accounts.push(name);
              else seen.set(f.id, { file: f, accounts: [name] });
            }
          } catch (err) {
            if (isInvalidGrant(err)) {
              markNeedsReconnect(acc);
              errors.push(`${name}: cần kết nối lại`);
            } else errors.push(`${name}: ${errMessage(err)}`);
          }
        }),
      );
      const results = [...seen.values()].map(({ file, accounts: accs }) => ({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        owner: file.owners?.[0]?.emailAddress ?? file.owners?.[0]?.displayName ?? null,
        link: folderLink(file),
        modifiedTime: file.modifiedTime ?? null,
        account: accs[0],
        ...(accs.length > 1 ? { alsoVisibleTo: accs.slice(1) } : {}),
      }));
      const payload: Record<string, unknown> = { query, count: results.length, results };
      if (errors.length) payload.errors = errors;
      return { content: JSON.stringify(payload, null, 2), isError: results.length === 0 && errors.length === accounts.length };
    },
  });

  ctx.tools.register({
    name: "gdrive_read",
    description:
      "Read a Google Drive / Docs / Sheets / Slides file or folder by link or file id, using whichever connected Google account has access (Docs → markdown, Sheets → tables, Slides → text, folders → listing, PDFs/Office → extracted text). Also works for public 'anyone with the link' files.",
    inputSchema: {
      type: "object",
      properties: {
        url_or_id: { type: "string", description: "A docs.google.com / drive.google.com link or a Drive file id" },
        account: { type: "string", description: "Optional: try this account first (email or connector id)" },
        max_chars: { type: "number", description: "Max characters of content to return (default 40000)" },
      },
      required: ["url_or_id"],
    },
    readOnly: true,
    category: "connector",
    summarize: (i: { url_or_id?: string }) => `Read Google file ${i?.url_or_id ?? ""}`,
    async execute(input: { url_or_id?: string; account?: string; max_chars?: number }, tctx) {
      const raw = String(input?.url_or_id ?? "").trim();
      const link = parseUrlOrId(raw);
      if (!link) return { content: `Không nhận diện được link/ID Google Drive: ${raw}`, isError: true };
      const maxChars = Math.min(200_000, Math.max(1000, Math.floor(Number(input.max_chars) || 40_000)));
      try {
        const r = await resolveParsed(link.url, link, { preferConnectorId: input.account, maxChars, signal: tctx.signal });
        const via = r.via.email ? `google:${r.via.email}` : "public link";
        const header = `# ${r.title}\n_type: ${typeLabel(r.mime)} · via ${via} · ${r.url}${r.truncated ? ` · truncated to ${maxChars} chars` : ""}_\n\n`;
        return { content: header + r.content };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    },
  });

  // ── public API ──
  return {
    canHandle(url: string): boolean {
      return parseGoogleUrl(url) !== null;
    },

    async resolve(url: string, opts: { preferConnectorId?: ID; maxChars: number }): Promise<ResolvedLink> {
      const link = parseGoogleUrl(url);
      if (!link) throw new RpcError("bad_link", `Không nhận diện được link Google: ${url}`);
      return resolveParsed(url, link, { preferConnectorId: opts.preferConnectorId, maxChars: opts.maxChars });
    },

    async startAuth(): Promise<{ url: string }> {
      gcPending();
      const client = newOAuthClient();
      const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
      const state = crypto.randomUUID().replace(/-/g, "");
      pending.set(state, { verifier: codeVerifier, createdAt: Date.now() });
      const url = client.generateAuthUrl({
        access_type: "offline",
        prompt: "consent select_account",
        include_granted_scopes: true,
        scope: SCOPES,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: CodeChallengeMethod.S256,
        redirect_uri: redirectUri,
      });
      return { url };
    },

    getConfig() {
      return configInfo();
    },

    setConfig(input: { clientId?: string; clientSecret?: string }) {
      const cur = (() => {
        try {
          return JSON.parse(ctx.secrets.get(CLIENT_SECRET_KEY) ?? "{}") as Partial<OAuthClientConfig>;
        } catch {
          return {} as Partial<OAuthClientConfig>;
        }
      })();
      const clientId = input.clientId !== undefined ? input.clientId.trim() : cur.clientId;
      const clientSecret = input.clientSecret !== undefined ? input.clientSecret.trim() : cur.clientSecret;
      if (!clientId && !clientSecret) ctx.secrets.delete(CLIENT_SECRET_KEY);
      else {
        if (clientId && !/\.apps\.googleusercontent\.com$/.test(clientId)) {
          throw new RpcError("bad_request", "Client ID không hợp lệ – phải có dạng xxxxx.apps.googleusercontent.com");
        }
        ctx.secrets.set(CLIENT_SECRET_KEY, JSON.stringify({ clientId: clientId ?? "", clientSecret: clientSecret ?? "" }));
      }
      clients.clear(); // tokens are bound to the client id; rebuild lazily
      return configInfo();
    },
  };
}
