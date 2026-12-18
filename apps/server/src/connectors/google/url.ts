/**
 * Google Drive / Docs / Sheets / Slides link parsing.
 */

export type GoogleLinkKind =
  | "document"
  | "spreadsheets"
  | "presentation"
  | "drawings"
  | "forms"
  | "file"
  | "folder"
  | "unknown";

export interface ParsedGoogleLink {
  /** Drive file / folder id (or published id when `published` is true) */
  id: string;
  kind: GoogleLinkKind;
  /** resource key for link-shared files created before 2021 security update */
  resourceKey?: string;
  /** Sheets tab id from #gid= / ?gid= */
  gid?: string;
  /** docs.google.com/.../d/e/<pubId>/pub – "published to the web" links (not a Drive id) */
  published?: boolean;
  url: string;
}

const ID_RE = /^[a-zA-Z0-9_-]{10,}$/;
const GOOGLE_HOSTS = [
  "docs.google.com",
  "drive.google.com",
  "sheets.google.com",
  "slides.google.com",
  "drive.usercontent.google.com",
];

export function isLikelyDriveId(s: string): boolean {
  return ID_RE.test(s.trim());
}

function hostOk(host: string): boolean {
  const h = host.toLowerCase();
  return GOOGLE_HOSTS.includes(h) || h.endsWith(".googleusercontent.com");
}

export function parseGoogleUrl(raw: string): ParsedGoogleLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || !hostOk(u.hostname)) return null;

  const path = u.pathname;
  const resourceKey = u.searchParams.get("resourcekey") ?? u.searchParams.get("resourceKey") ?? undefined;
  const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
  const gid = u.searchParams.get("gid") ?? hashParams.get("gid") ?? undefined;
  const base = { resourceKey: resourceKey || undefined, gid: gid || undefined, url: raw.trim() };

  // kind from docs.google.com/<kind>/...
  let kind: GoogleLinkKind = "unknown";
  const km = path.match(/^\/(document|spreadsheets|presentation|drawings|forms)\b/);
  if (km) kind = km[1] as GoogleLinkKind;
  else if (u.hostname === "sheets.google.com") kind = "spreadsheets";
  else if (u.hostname === "slides.google.com") kind = "presentation";

  // published to web: /document/d/e/<pubId>/pub
  const pub = path.match(/\/d\/e\/([a-zA-Z0-9_-]{10,})/);
  if (pub) return { ...base, id: pub[1]!, kind, published: true };

  // folders: /drive/folders/<id>, /drive/u/1/folders/<id>
  const folder = path.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (folder) return { ...base, id: folder[1]!, kind: "folder" };

  // /d/<id> (docs + drive.google.com/file/d/<id>, with optional /u/N/ prefix)
  const d = path.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
  if (d) return { ...base, id: d[1]!, kind: kind === "unknown" ? "file" : kind };

  // ?id=<id> : /open?id=, /uc?id=, drive.usercontent.google.com/download?id=, /file?id=
  const qid = u.searchParams.get("id");
  if (qid && ID_RE.test(qid)) return { ...base, id: qid, kind: kind === "unknown" ? "file" : kind };

  // spreadsheets ccc?key=<id> (very old links)
  const key = u.searchParams.get("key");
  if (key && ID_RE.test(key)) return { ...base, id: key, kind: "spreadsheets" };

  return null;
}

/** Accept a URL or a bare Drive id. */
export function parseUrlOrId(input: string): ParsedGoogleLink | null {
  const s = input.trim();
  if (isLikelyDriveId(s) && !s.includes("/")) {
    return { id: s, kind: "unknown", url: `https://drive.google.com/open?id=${s}` };
  }
  return parseGoogleUrl(s);
}
