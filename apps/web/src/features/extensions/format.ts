/** Prettier, loaded the first time it is needed. Honours a JSON or simple YAML .prettierrc and package.json#prettier. */
import { diffLines } from "diff";
import type { ID } from "@hipide/shared";
import { rpc } from "@/lib/rpc";
import { monaco } from "@/features/editor/monaco";
import { getModel } from "@/features/editor/buffers";
import { toast } from "@/components/ui";
import { extEnabled } from "./store";

const PARSER: Record<string, string> = {
  javascript: "babel",
  typescript: "typescript",
  json: "json",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  markdown: "markdown",
  yaml: "yaml",
  graphql: "graphql",
};

function parserFor(path: string, language: string): string | undefined {
  if (/\.vue$/i.test(path)) return "vue";
  if (/\.(svelte|astro)$/i.test(path)) return undefined; // shown as HTML here, but Prettier needs extra plugins for them
  return PARSER[language];
}
export const canFormat = (path: string, language: string) => !!parserFor(path, language);

async function load() {
  const [prettier, ...plugins] = await Promise.all([
    import("prettier/standalone"),
    import("prettier/plugins/babel"),
    import("prettier/plugins/estree"),
    import("prettier/plugins/typescript"),
    import("prettier/plugins/postcss"),
    import("prettier/plugins/html"),
    import("prettier/plugins/markdown"),
    import("prettier/plugins/yaml"),
    import("prettier/plugins/graphql"),
  ]);
  return { prettier, plugins: plugins.map((p: any) => p.default ?? p) };
}
let loading: ReturnType<typeof load> | undefined;
function loadOnce() {
  loading ??= load().catch((e) => {
    loading = undefined;
    throw e;
  });
  return loading;
}

const OPTIONS = new Set([
  "printWidth",
  "tabWidth",
  "useTabs",
  "semi",
  "singleQuote",
  "quoteProps",
  "jsxSingleQuote",
  "trailingComma",
  "bracketSpacing",
  "bracketSameLine",
  "objectWrap",
  "arrowParens",
  "proseWrap",
  "htmlWhitespaceSensitivity",
  "vueIndentScriptAndStyle",
  "singleAttributePerLine",
  "experimentalTernaries",
  "experimentalOperatorPosition",
]);
const known = (o: unknown) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([k]) => OPTIONS.has(k)));

function parseRc(text: string): Record<string, unknown> {
  try {
    return known(JSON.parse(text));
  } catch {
    const value = (v: string) => (v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v);
    return known(Object.fromEntries([...text.matchAll(/^(\w+):[ \t]*["']?([^"'#\r\n]*?)["']?[ \t]*(?:#.*)?\r?$/gm)].map((m) => [m[1]!, value(m[2]!)])));
  }
}

async function readConfig(projectId: ID): Promise<Record<string, unknown>> {
  const read = (path: string) =>
    rpc("fs.read", { projectId, path }).then(
      (f) => f.content,
      () => null,
    );
  const [rc, rcJson, pkg] = await Promise.all([read(".prettierrc"), read(".prettierrc.json"), read("package.json")]);
  const text = rc ?? rcJson;
  if (text) return parseRc(text);
  try {
    return known(JSON.parse(pkg ?? "{}").prettier);
  } catch {
    return {};
  }
}

/** Formats an open file. Returns an error message, or null when done. */
export async function formatPath(projectId: ID, path: string): Promise<string | null> {
  const model = getModel(path);
  if (!model) return "File chưa mở xong";
  const parser = parserFor(path, model.getLanguageId());
  if (!parser) return `Prettier không hỗ trợ loại file này (${model.getLanguageId()})`;
  const before = model.getValue(monaco.editor.EndOfLinePreference.LF);
  const version = model.getVersionId();
  let after: string;
  try {
    const [{ prettier, plugins }, config] = await Promise.all([loadOnce(), readConfig(projectId)]);
    const { tabSize, insertSpaces } = model.getOptions();
    after = await prettier.format(before, { tabWidth: tabSize, useTabs: !insertSpaces, ...config, parser, plugins, endOfLine: "lf" });
  } catch (e) {
    return (e instanceof Error ? e.message : String(e)).split("\n")[0]!;
  }
  if (after === before) return null;
  if (model.isDisposed() || model.getVersionId() !== version) return "File vừa được sửa trong lúc format, thử lại nhé";

  // replace only the lines that changed, so cursor and scroll position stay
  const extra = model.getEOL().length - 1;
  const length = (s: string) => s.length + extra * (s.split("\n").length - 1);
  const edits: Array<{ from: number; to: number; text: string }> = [];
  let at = 0;
  let touching = false;
  for (const part of diffLines(before, after)) {
    if (!part.added && !part.removed) {
      touching = false;
      at += length(part.value);
      continue;
    }
    if (!touching) edits.push({ from: at, to: at, text: "" });
    touching = true;
    const edit = edits[edits.length - 1]!;
    if (part.added) edit.text += part.value;
    else edit.to = at += length(part.value);
  }
  model.pushStackElement();
  model.pushEditOperations(
    [],
    edits.map((e) => ({ range: monaco.Range.fromPositions(model.getPositionAt(e.from), model.getPositionAt(e.to)), text: e.text })),
    () => null,
  );
  model.pushStackElement();
  return null;
}

export async function formatNow(projectId: ID, path: string) {
  if (!extEnabled("prettier")) return void toast("Prettier đang tắt", { description: "Bật lại trong Extensions" });
  const err = await formatPath(projectId, path);
  if (err) toast.error("Không format được", { description: err });
}
