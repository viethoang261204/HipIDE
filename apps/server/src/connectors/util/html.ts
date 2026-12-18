/**
 * HTML → readable markdown: linkedom DOM → @mozilla/readability → turndown
 * (fenced code blocks with language, GFM tables, absolute links). Falls back to the cleaned body.
 */
import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";

const NOISE_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "svg",
  "canvas",
  "form",
  "button",
  "input",
  "select",
  "textarea",
  "link",
  "meta",
];
const LAYOUT_NOISE = ["nav", "header", "footer", "aside", "[role=navigation]", "[role=banner]", "[role=contentinfo]", "[aria-hidden=true]", ".cookie", "#cookie-banner"];

function cellText(td: any, service: TurndownService): string {
  const md = service.turndown(td.innerHTML ?? "");
  return md.replace(/\n+/g, " ").replace(/\|/g, "\\|").trim();
}

function createTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
    strongDelimiter: "**",
    linkStyle: "inlined",
    hr: "---",
  });
  td.remove(["script", "style", "noscript", "template"] as any);

  // <pre> (with or without <code>) → fenced block with language when detectable
  td.addRule("fencedPre", {
    filter: (node: any) => node.nodeName === "PRE",
    replacement: (_content: string, node: any) => {
      const codeEl = node.querySelector?.("code") ?? node;
      const cls = `${codeEl.getAttribute?.("class") ?? ""} ${node.getAttribute?.("class") ?? ""} ${node.parentNode?.getAttribute?.("class") ?? ""}`;
      const langMatch = /(?:language|lang|highlight-source)-([a-z0-9+#_-]+)/i.exec(cls);
      const lang = langMatch ? langMatch[1]!.toLowerCase() : "";
      const code = String(codeEl.textContent ?? "").replace(/\n$/, "");
      const fence = code.includes("```") ? "~~~~" : "```";
      return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
    },
  });

  // GFM tables
  const service = td;
  td.addRule("table", {
    filter: (node: any) => node.nodeName === "TABLE",
    replacement: (_content: string, node: any) => {
      const rows: any[] = Array.from(node.querySelectorAll?.("tr") ?? []);
      if (!rows.length) return "";
      const matrix = rows.map((tr) => Array.from(tr.children ?? []).filter((c: any) => c.nodeName === "TD" || c.nodeName === "TH").map((c) => cellText(c, service)));
      const width = Math.max(...matrix.map((r) => r.length));
      if (width === 0) return "";
      const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
      const [head, ...body] = matrix;
      const lines = [`| ${pad(head!).join(" | ")} |`, `| ${Array(width).fill("---").join(" | ")} |`, ...body.map((r) => `| ${pad(r).join(" | ")} |`)];
      const caption = node.querySelector?.("caption")?.textContent?.trim();
      return `\n\n${caption ? `**${caption}**\n\n` : ""}${lines.join("\n")}\n\n`;
    },
  });

  // images: keep alt + absolute url, drop data: URIs
  td.addRule("img", {
    filter: "img",
    replacement: (_c: string, node: any) => {
      const src = node.getAttribute?.("src") ?? "";
      const alt = (node.getAttribute?.("alt") ?? "").replace(/[\[\]]/g, "");
      if (!src || src.startsWith("data:")) return alt ? `[image: ${alt}]` : "";
      return `![${alt}](${src})`;
    },
  });
  return td;
}

let turndown: TurndownService | null = null;
function getTurndown(): TurndownService {
  return (turndown ??= createTurndown());
}

function absolutize(document: any, baseUrl: string): void {
  const fix = (el: any, attr: string) => {
    const v = el.getAttribute(attr);
    if (!v || v.startsWith("#") || /^(data|javascript|mailto|tel):/i.test(v)) return;
    try {
      el.setAttribute(attr, new URL(v, baseUrl).href);
    } catch {
      /* ignore */
    }
  };
  for (const a of document.querySelectorAll("a[href]")) fix(a, "href");
  for (const img of document.querySelectorAll("img")) {
    // lazy-loaded images
    const lazy = img.getAttribute("data-src") ?? img.getAttribute("data-original");
    if (lazy && (!img.getAttribute("src") || img.getAttribute("src").startsWith("data:"))) img.setAttribute("src", lazy);
    fix(img, "src");
  }
}

function tidy(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function metaContent(document: any, selector: string): string | null {
  const v = document.querySelector(selector)?.getAttribute("content");
  return v ? String(v).trim() : null;
}

export interface HtmlExtract {
  title: string;
  markdown: string;
  byline?: string | null;
  siteName?: string | null;
  excerpt?: string | null;
}

export function htmlToMarkdown(html: string, baseUrl: string): HtmlExtract {
  const { document } = parseHTML(html) as any;
  absolutize(document, baseUrl);

  const rawTitle =
    metaContent(document, 'meta[property="og:title"]') ??
    (document.querySelector("title")?.textContent ?? "").trim() ??
    "";
  const h1 = (document.querySelector("h1")?.textContent ?? "").trim();

  // Readability mutates the document → run it on a clone
  let article: ReturnType<Readability["parse"]> = null;
  try {
    const { document: clone } = parseHTML(document.toString()) as any;
    article = new Readability(clone as any, { charThreshold: 300, keepClasses: true }).parse();
  } catch {
    article = null;
  }

  const td = getTurndown();
  let markdown = "";
  if (article?.content && (article.textContent ?? "").trim().length >= 200) {
    try {
      markdown = tidy(td.turndown(article.content));
    } catch {
      markdown = "";
    }
  }
  if (!markdown) {
    // fallback: cleaned <body>
    for (const sel of [...NOISE_SELECTORS, ...LAYOUT_NOISE]) {
      for (const el of document.querySelectorAll(sel)) el.remove();
    }
    const main = document.querySelector("main, article, [role=main]") ?? document.body ?? document.documentElement;
    const inner = main?.innerHTML ?? "";
    try {
      markdown = tidy(td.turndown(inner || ""));
    } catch {
      markdown = "";
    }
    if (!markdown) markdown = tidy(String(main?.textContent ?? "").replace(/[ \t]+/g, " "));
    if (!markdown) {
      // last resort: body with nav etc. intact
      const { document: d2 } = parseHTML(html) as any;
      for (const sel of NOISE_SELECTORS) for (const el of d2.querySelectorAll(sel)) el.remove();
      markdown = tidy(String(d2.body?.textContent ?? d2.documentElement?.textContent ?? "").replace(/[ \t]+/g, " "));
    }
  }

  const title = (article?.title?.trim() || rawTitle || h1 || "").replace(/\s+/g, " ").trim();
  return {
    title,
    markdown,
    byline: article?.byline ?? null,
    siteName: article?.siteName ?? metaContent(document, 'meta[property="og:site_name"]'),
    excerpt: article?.excerpt ?? metaContent(document, 'meta[name="description"]'),
  };
}
