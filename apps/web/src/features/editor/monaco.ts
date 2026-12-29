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
let loaderConfigured = false;

/** Point @monaco-editor/react at the bundled monaco instance (never the CDN). */
function configureLoader() {
  if (loaderConfigured) return;
  loaderConfigured = true;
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
}
// Run at import time: the shell imports EditorArea at startup, so any <Editor/> from
// @monaco-editor/react elsewhere in the app already resolves to the local instance.
configureLoader();

export const DARK_THEME = "hipide-dark";
export const LIGHT_THEME = "hipide-light";

function defineThemes() {
  monaco.editor.defineTheme(DARK_THEME, {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "comment", foreground: "8a8d95", fontStyle: "italic" },
      { token: "keyword", foreground: "a9c0de" },
      { token: "keyword.control", foreground: "a9c0de" },
      { token: "string", foreground: "b3c79c" },
      { token: "string.escape", foreground: "b3c79c" },
      { token: "number", foreground: "d9b27c" },
      { token: "regexp", foreground: "d99a8c" },
      { token: "type", foreground: "cfd3dc" },
      { token: "type.identifier", foreground: "cfd3dc" },
      { token: "identifier", foreground: "e4e5e8" },
      { token: "delimiter", foreground: "a0a3ab" },
      { token: "operator", foreground: "a0a3ab" },
      { token: "tag", foreground: "d99a8c" },
      { token: "attribute.name", foreground: "d9b27c" },
      { token: "attribute.value", foreground: "b3c79c" },
      { token: "variable", foreground: "e4e5e8" },
      { token: "variable.predefined", foreground: "86a9d4" },
      { token: "constant", foreground: "d9b27c" },
      { token: "key", foreground: "a9c0de" },
      { token: "string.key.json", foreground: "a9c0de" },
      { token: "string.value.json", foreground: "b3c79c" },
      { token: "metatag", foreground: "d99a8c" },
    ],
    colors: {
      "editor.background": "#1f1f1f",
      "editor.foreground": "#e4e5e8",
      "editorLineNumber.foreground": "#5a5d66",
      "editorLineNumber.activeForeground": "#a0a3ab",
      "editor.lineHighlightBackground": "#181818",
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": "#86a9d440",
      "editor.inactiveSelectionBackground": "#86a9d422",
      "editor.selectionHighlightBackground": "#86a9d422",
      "editor.wordHighlightBackground": "#86a9d41a",
      "editor.findMatchBackground": "#f59e0b55",
      "editor.findMatchHighlightBackground": "#f59e0b26",
      "editorCursor.foreground": "#a9c0de",
      "editorWhitespace.foreground": "#3a3c43",
      "editorIndentGuide.background1": "#26272b",
      "editorIndentGuide.activeBackground1": "#45474f",
      "editorBracketMatch.background": "#86a9d426",
      "editorBracketMatch.border": "#86a9d480",
      "editorGutter.background": "#1f1f1f",
      "editorWidget.background": "#181818",
      "editorWidget.border": "#3a3c43",
      "editorSuggestWidget.background": "#181818",
      "editorSuggestWidget.border": "#3a3c43",
      "editorSuggestWidget.selectedBackground": "#313131",
      "editorHoverWidget.background": "#181818",
      "editorHoverWidget.border": "#3a3c43",
      "input.background": "#2b2b2b",
      "input.border": "#3a3c43",
      "focusBorder": "#86a9d4",
      "list.hoverBackground": "#313131",
      "list.activeSelectionBackground": "#86a9d433",
      "list.highlightForeground": "#a9c0de",
      "scrollbarSlider.background": "#3a3c4399",
      "scrollbarSlider.hoverBackground": "#45474fcc",
      "scrollbarSlider.activeBackground": "#86a9d466",
      "minimap.background": "#1f1f1f",
      "diffEditor.insertedTextBackground": "#22c55e22",
      "diffEditor.removedTextBackground": "#ef444426",
      "diffEditor.insertedLineBackground": "#22c55e14",
      "diffEditor.removedLineBackground": "#ef444418",
      "diffEditorGutter.insertedLineBackground": "#22c55e22",
      "diffEditorGutter.removedLineBackground": "#ef444426",
      "diffEditor.diagonalFill": "#3a3c4366",
      "editorOverviewRuler.border": "#00000000",
      "editorStickyScroll.background": "#1f1f1f",
      "editorStickyScrollHover.background": "#181818",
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
      "editor.selectionBackground": "#86a9d433",
      "editorCursor.foreground": "#86a9d4",
      "focusBorder": "#86a9d4",
      "editorLineNumber.foreground": "#c3c9d6",
      "editorLineNumber.activeForeground": "#5d667b",
    },
  });
}

/** Idempotent: wires workers, themes, TS defaults and the react loader. */
export function setupMonaco(): Monaco {
  if (initialized) return monaco;
  initialized = true;

  configureLoader();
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

let customTheme: string | null = null;
/** Show a theme defined by an extension; null = HipIDE's own dark or light. */
export function setCustomTheme(name: string | null) {
  customTheme = name;
  monaco.editor.setTheme(currentTheme());
}

export function currentTheme(): string {
  if (customTheme) return customTheme;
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
