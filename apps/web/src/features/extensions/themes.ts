/** Applies a VS Code colour theme to the editor (token colours) and to the whole window (design tokens). */
import type { ExtensionTheme } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { applyTheme, dataStore } from "@/stores/data";
import { monaco, setCustomTheme } from "@/features/editor/monaco";
import { failed, useExt } from "./store";

type Rgb = [number, number, number];
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const CLAY: Rgb = [189, 90, 56];

/** #rgb, #rgba, #rrggbb or #rrggbbaa, flattened onto a background */
function parse(hex: unknown, on: Rgb): Rgb | null {
  let h = typeof hex === "string" ? (/^#([0-9a-f]{3,8})$/i.exec(hex.trim())?.[1] ?? "") : "";
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
  if (h.length !== 6 && h.length !== 8) return null;
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  const a = h.length === 8 ? n(6) / 255 : 1;
  return on.map((b, i) => Math.round(n(i * 2) * a + b * (1 - a))) as Rgb;
}
const hex = (c: Rgb) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
const mix = (a: Rgb, b: Rgb, t: number) => a.map((v, i) => Math.round(v * (1 - t) + b[i]! * t)) as Rgb;
function lum(c: Rgb): number {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: Rgb, b: Rgb): number {
  const [x, y] = [lum(a), lum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** move a colour towards black or white until it can be read on every given background */
function readable(c: Rgb, backs: Rgb[], min: number): Rgb {
  const to = lum(backs[0]!) < 0.18 ? WHITE : BLACK;
  for (let i = 0; i < 20; i++) {
    const m = mix(c, to, i / 20);
    if (backs.every((b) => contrast(m, b) >= min)) return m;
  }
  return to;
}

/** HipIDE's design tokens for a theme. */
export function designTokens(t: ExtensionTheme): Record<string, string> {
  const dark = t.type === "dark";
  const base: Rgb = dark ? [31, 31, 31] : WHITE;
  const bg = parse(t.colors["editor.background"], base) ?? base;
  const ink = dark ? WHITE : BLACK;
  const pick = (keys: string[], fallback: Rgb) => {
    for (const k of keys) {
      const c = parse(t.colors[k], bg);
      if (c) return c;
    }
    return fallback;
  };
  const panel = pick(["sideBar.background", "activityBar.background"], mix(bg, BLACK, dark ? 0.15 : 0.04));
  const hover = mix(bg, ink, 0.1);
  const backs = [bg, panel];
  const fg = readable(pick(["foreground", "editor.foreground", "sideBar.foreground"], mix(bg, ink, 0.83)), backs, 7);
  const accent = pick(["button.background", "activityBarBadge.background", "focusBorder"], CLAY);
  const onAccent = pick(["button.foreground"], WHITE);
  const text = (keys: string[], fallback: Rgb) => hex(readable(pick(keys, fallback), backs, 4.5));
  return {
    bg: hex(bg),
    panel: hex(panel),
    elev: hex(mix(bg, ink, 0.06)),
    hover: hex(hover),
    line: hex(mix(bg, ink, 0.14)),
    fg: hex(fg),
    muted: hex(readable(mix(fg, bg, 0.28), [...backs, hover], 4.5)),
    faint: hex(readable(mix(fg, bg, 0.42), backs, 4.5)),
    accent: hex(accent),
    "on-accent": hex(contrast(onAccent, accent) >= 4.5 ? onAccent : contrast(WHITE, accent) >= contrast(BLACK, accent) ? WHITE : BLACK),
    clay: text(["activityBarBadge.background", "button.background", "focusBorder"], accent),
    "accent-2": text(["textLink.foreground", "focusBorder"], dark ? [77, 170, 252] : [0, 95, 184]),
    ok: text(["gitDecoration.untrackedResourceForeground", "terminal.ansiGreen"], dark ? [115, 201, 145] : [42, 115, 70]),
    warn: text(["editorWarning.foreground", "terminal.ansiYellow"], dark ? [226, 176, 74] : [133, 90, 10]),
    err: text(["errorForeground", "editorError.foreground", "terminal.ansiRed"], dark ? [244, 135, 113] : [181, 53, 46]),
  };
}

/** Monaco's own token names → the TextMate scopes a VS Code theme colours, most specific first. */
const TOKENS: Array<[string, string[]]> = [
  ["comment", ["comment.line", "comment"]],
  ["keyword", ["keyword.control", "keyword", "storage.type", "storage"]],
  ["string", ["string.quoted", "string"]],
  ["string.escape", ["constant.character.escape", "constant.character", "string"]],
  ["regexp", ["string.regexp", "string"]],
  ["number", ["constant.numeric", "constant"]],
  ["constant", ["constant.language", "constant"]],
  ["type", ["entity.name.type", "support.type", "support.class", "entity.name"]],
  ["type.identifier", ["entity.name.type", "support.type", "support.class", "entity.name"]],
  ["identifier", ["variable.other.readwrite", "variable.other", "variable"]],
  ["variable", ["variable.other", "variable"]],
  ["variable.predefined", ["variable.language", "support.variable", "variable"]],
  ["delimiter", ["punctuation"]],
  ["operator", ["keyword.operator", "keyword"]],
  ["tag", ["entity.name.tag"]],
  ["metatag", ["entity.name.tag"]],
  ["attribute.name", ["entity.other.attribute-name"]],
  ["attribute.value", ["string.quoted", "string"]],
  ["attribute.value.number", ["constant.numeric"]],
  ["attribute.name.css", ["support.type.property-name", "support.type"]],
  ["attribute.name.scss", ["support.type.property-name", "support.type"]],
  ["attribute.name.less", ["support.type.property-name", "support.type"]],
  ["attribute.value.css", ["support.constant.property-value", "support.constant"]],
  ["tag.css", ["entity.other.attribute-name.class.css", "entity.name.tag"]],
  ["string.key.json", ["support.type.property-name.json", "support.type.property-name", "support.type", "entity.name.tag"]],
  ["string.value.json", ["string.quoted", "string"]],
  ["keyword.md", ["markup.heading", "entity.name.section", "keyword"]],
  ["annotation", ["meta.decorator", "entity.name.function", "support.function"]],
];

/** The theme's rule for the first scope that has one; "string" also colours "string.quoted", later rules win ties. */
function lookup(t: ExtensionTheme, wanted: string[]) {
  for (const want of wanted) {
    let best: { len: number; rule: ExtensionTheme["rules"][number] } | null = null;
    for (const rule of t.rules) {
      if (!rule.foreground) continue;
      for (const s of rule.scopes) {
        if (s && (want === s || want.startsWith(s + ".")) && (!best || s.length >= best.len)) best = { len: s.length, rule };
      }
    }
    if (best) return best.rule;
  }
  return null;
}

function editorTheme(t: ExtensionTheme): monaco.editor.IStandaloneThemeData {
  const rules: monaco.editor.ITokenThemeRule[] = [];
  for (const [token, scopes] of TOKENS) {
    const r = lookup(t, scopes);
    const c = parse(r?.foreground, BLACK);
    if (c) rules.push({ token, foreground: hex(c).slice(1), fontStyle: r!.fontStyle });
  }
  const colors = Object.fromEntries(Object.entries(t.colors).filter(([, v]) => parse(v, BLACK)));
  return { base: t.type === "dark" ? "vs-dark" : "vs", inherit: true, rules, colors };
}

const NAME = "hipide-extension";
let shown: string | null = null;
let seq = 0;

function clearTokens() {
  const style = document.documentElement.style;
  for (const p of [...style].filter((x) => x.startsWith("--color-"))) style.removeProperty(p);
}

async function sync() {
  const want = dataStore.get().settings?.colorTheme ?? null;
  const key = want && `${want.ext}/${want.label}`;
  if (key === shown) return;
  const mine = ++seq;
  let theme: ExtensionTheme | null = null;
  if (want) {
    try {
      theme = await rpc("ext.theme", { id: want.ext, label: want.label });
    } catch (e) {
      console.warn("[HipIDE] colour theme failed", e);
    }
    if (mine !== seq) return;
  }
  clearTokens();
  shown = theme ? key : null;
  if (!theme) {
    setCustomTheme(null);
    applyTheme(dataStore.get().settings?.theme ?? "dark");
    return;
  }
  for (const [k, v] of Object.entries(designTokens(theme))) document.documentElement.style.setProperty(`--color-${k}`, v);
  applyTheme(theme.type, false);
  monaco.editor.defineTheme(NAME, editorTheme(theme));
  setCustomTheme(NAME);
}

let started = false;
export function startThemes() {
  if (started) return;
  started = true;
  void sync();
  dataStore.subscribe((s, prev) => {
    if (s.settings?.colorTheme !== prev.settings?.colorTheme) void sync();
  });
}

export function pickTheme(theme: { ext: string; label: string } | null) {
  dataStore.updateSettings({ colorTheme: theme }).catch(failed("Không đổi được theme"));
}

export async function uninstall(id: string) {
  if (dataStore.get().settings?.colorTheme?.ext === id) pickTheme(null);
  try {
    await rpc("ext.uninstall", { id });
    useExt.setState((s) => ({ installed: s.installed.filter((e) => e.id !== id) }));
  } catch (e) {
    failed("Không gỡ được extension")(e);
  }
}
