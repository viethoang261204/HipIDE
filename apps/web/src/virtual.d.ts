declare module "virtual:file-icons" {
  const tables: {
    file: string;
    folder: string;
    folderOpen: string;
    names: Record<string, string>;
    exts: Record<string, string>;
    folders: Record<string, string>;
    foldersOpen: Record<string, string>;
  };
  export default tables;
}
// Monaco internals without public types; used by features/editor/outline.ts only
declare module "monaco-editor/editor/contrib/documentSymbols/browser/outlineModel" {
  export const OutlineModel: any;
}
declare module "monaco-editor/editor/standalone/browser/standaloneServices" {
  export const StandaloneServices: any;
}
declare module "monaco-editor/editor/common/services/languageFeatures" {
  export const ILanguageFeaturesService: any;
}
