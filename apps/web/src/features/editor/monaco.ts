/**
 * Local Monaco setup (no CDN): works offline, in Electron and inside a VS Code webview.
 * - workers are bundled by Vite via `?worker` imports
 * - @monaco-editor/react's loader is pointed at the local `monaco-editor` instance so any
 *   other feature using <Editor/> from @monaco-editor/react also stays offline.
 * - HipIDE dark/light themes matching the design tokens in index.css.
 */
import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

export { monaco };
export type Monaco = typeof monaco;

declare global {
  interface Window {
    MonacoEnvironment?: { getWorker(workerId: string, label: string): Worker };
  }
}

let initialized = false;

export const DARK_THEME = "hipide-dark";
export const LIGHT_THEME = "hipide-light";

function defineThemes() {
  monaco.editor.defineTheme(DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "5b6378", fontStyle: "italic" },
      { token: "keyword", foreground: "a78bfa" },
      { token: "keyword.control", foreground: "c084fc" },
      { token: "string", foreground: "86efac" },
      { token: "string.escape", foreground: "5eead4" },
      { token: "number", foreground: "fbbf24" },
      { token: "regexp", foreground: "f472b6" },
      { token: "type", foreground: "67e8f9" },
      { token: "type.identifier", foreground: "67e8f9" },
      { token: "identifier", foreground: "e6e9f2" },
      { token: "delimiter", foreground: "8b93a7" },
      { token: "operator", foreground: "8b93a7" },
      { token: "tag", foreground: "f472b6" },
      { token: "attribute.name", foreground: "fbbf24" },
      { token: "attribute.value", foreground: "86efac" },
      { token: "variable", foreground: "e6e9f2" },
      { token: "variable.predefined", foreground: "22d3ee" },
      { token: "constant", foreground: "fbbf24" },
      { token: "key", foreground: "93c5fd" },
      { token: "string.key.json", foreground: "93c5fd" },
      { token: "string.value.json", foreground: "86efac" },
      { token: "metatag", foreground: "f472b6" },
    ],
    colors: {
      "editor.background": "#0b0d12",
      "editor.foreground": "#e6e9f2",
      "editorLineNumber.foreground": "#3a4152",
      "editorLineNumber.activeForeground": "#8b93a7",
      "editor.lineHighlightBackground": "#11141b",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#7c5cff40",
      "editor.inactiveSelectionBackground": "#7c5cff22",
      "editor.selectionHighlightBackground": "#7c5cff22",
      "editor.wordHighlightBackground": "#22d3ee1a",
      "editor.findMatchBackground": "#f59e0b55",
      "editor.findMatchHighlightBackground": "#f59e0b26",
      "editorCursor.foreground": "#a78bfa",
      "editorWhitespace.foreground": "#262c3a",
      "editorIndentGuide.background1": "#1a1f2a",
      "editorIndentGuide.activeBackground1": "#2e3547",
      "editorBracketMatch.background": "#7c5cff26",
      "editorBracketMatch.border": "#7c5cff80",
      "editorGutter.background": "#0b0d12",
      "editorWidget.background": "#11141b",
      "editorWidget.border": "#262c3a",
      "editorSuggestWidget.background": "#11141b",
      "editorSuggestWidget.border": "#262c3a",
      "editorSuggestWidget.selectedBackground": "#1e2330",
      "editorHoverWidget.background": "#11141b",
      "editorHoverWidget.border": "#262c3a",
      "input.background": "#171b24",
      "input.border": "#262c3a",
      "focusBorder": "#7c5cff",
      "list.hoverBackground": "#1e2330",
      "list.activeSelectionBackground": "#7c5cff33",
      "list.highlightForeground": "#a78bfa",
      "scrollbarSlider.background": "#262c3a99",
      "scrollbarSlider.hoverBackground": "#323a4dcc",
      "scrollbarSlider.activeBackground": "#7c5cff66",
      "minimap.background": "#0b0d12",
      "diffEditor.insertedTextBackground": "#22c55e22",
      "diffEditor.removedTextBackground": "#ef444426",
      "diffEditor.insertedLineBackground": "#22c55e14",
      "diffEditor.removedLineBackground": "#ef444418",
      "diffEditorGutter.insertedLineBackground": "#22c55e22",
      "diffEditorGutter.removedLineBackground": "#ef444426",
      "diffEditor.diagonalFill": "#262c3a66",
      "editorOverviewRuler.border": "#00000000",
      "editorStickyScroll.background": "#0b0d12",
      "editorStickyScrollHover.background": "#11141b",
    },
  });
  monaco.editor.defineTheme(LIGHT_THEME, {
    base: "vs",
    inherit: true,
    rules: [{ token: "comment", foreground: "9aa3b5", fontStyle: "italic" }],
    colors: {
      "editor.background": "#ffffff",
      "editor.lineHighlightBackground": "#f1f3f8",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#7c5cff33",
      "editorCursor.foreground": "#7c5cff",
      "focusBorder": "#7c5cff",
      "editorLineNumber.foreground": "#c3c9d6",
      "editorLineNumber.activeForeground": "#5d667b",
    },
  });
}

/** Idempotent: wires workers, themes, TS defaults and the react loader. */
export function setupMonaco(): Monaco {
  if (initialized) return monaco;
  initialized = true;

  self.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
      switch (label) {
        case "json":
          return new JsonWorker();
        case "css":
        case "scss":
        case "less":
          return new CssWorker();
        case "html":
        case "handlebars":
        case "razor":
          return new HtmlWorker();
        case "typescript":
        case "javascript":
          return new TsWorker();
        default:
          return new EditorWorker();
      }
    },
  };

  try {
    loader.config({ monaco: monaco as any });
  } catch (e) {
    console.warn("[editor] monaco loader config failed", e);
  }

  defineThemes();

  // Sensible TS/JS defaults: we only see one file at a time, so don't drown the user in
  // "cannot find module" errors – keep syntax validation, relax semantic validation.
  try {
    const ts = (monaco as any).typescript ?? (monaco.languages as any).typescript;
    if (ts) {
      const compilerOptions = {
        target: ts.ScriptTarget?.ESNext ?? 99,
        module: ts.ModuleKind?.ESNext ?? 99,
        moduleResolution: ts.ModuleResolutionKind?.NodeJs ?? 2,
        jsx: ts.JsxEmit?.ReactJSX ?? 4,
        allowJs: true,
        allowNonTsExtensions: true,
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
      };
      for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) {
        d?.setCompilerOptions?.(compilerOptions);
        d?.setDiagnosticsOptions?.({ noSemanticValidation: true, noSyntaxValidation: false });
        d?.setEagerModelSync?.(true);
      }
    }
  } catch (e) {
    console.warn("[editor] TS defaults failed", e);
  }

  // Follow the app theme (html.light) live.
  const apply = () => monaco.editor.setTheme(currentTheme());
  apply();
  try {
    new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  } catch {
    /* ignore */
  }
  return monaco;
}

export function currentTheme(): string {
  return document.documentElement.classList.contains("light") ? LIGHT_THEME : DARK_THEME;
}

// ───────────────────────── language helpers ─────────────────────────

const EXTRA_EXT: Record<string, string> = {
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  jsonc: "json",
  json5: "json",
  vue: "html",
  svelte: "html",
  astro: "html",
  env: "ini",
  toml: "ini",
  conf: "ini",
  gitignore: "plaintext",
  lock: "plaintext",
};

const NAME_LANG: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "plaintext",
  ".gitignore": "plaintext",
  ".prettierrc": "json",
  ".eslintrc": "json",
  "tsconfig.json": "json",
};

/** Monaco language id for a file path. */
export function languageForPath(path: string, hint?: string): string {
  setupMonaco();
  const name = path.split("/").pop()?.toLowerCase() ?? "";
  if (NAME_LANG[name]) return NAME_LANG[name];
  if (name.startsWith(".env")) return "ini";
  const langs = monaco.languages.getLanguages();
  for (const l of langs) {
    if (l.filenames?.some((f) => f.toLowerCase() === name)) return l.id;
  }
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot) : "";
  if (ext) {
    for (const l of langs) {
      if (l.extensions?.some((e) => e.toLowerCase() === ext)) return l.id;
    }
    const extra = EXTRA_EXT[ext.slice(1)];
    if (extra) return extra;
  }
  if (hint && langs.some((l) => l.id === hint)) return hint;
  return "plaintext";
}

export function languageLabel(id: string): string {
  setupMonaco();
  const l = monaco.languages.getLanguages().find((x) => x.id === id);
  return l?.aliases?.[0] ?? id;
}

/** Stable URI for a project file model. */
export function fileUri(projectId: string, path: string) {
  return monaco.Uri.from({ scheme: "file", path: `/${projectId}/${path}` });
}

export function headUri(projectId: string, path: string) {
  return monaco.Uri.from({ scheme: "hipide-head", path: `/${projectId}/${path}` });
}
