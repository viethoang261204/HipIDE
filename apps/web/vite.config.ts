import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const target = process.env.HIPIDE_SERVER ?? "http://127.0.0.1:4317";

/** Serves the Material Icon Theme (MIT) under /file-icons/ and its name → icon tables as "virtual:file-icons". */
function fileIcons(): Plugin {
  const dir = path.dirname(createRequire(import.meta.url).resolve("material-icon-theme/package.json"));
  const theme = JSON.parse(readFileSync(path.join(dir, "dist/material-icons.json"), "utf8"));
  const used = new Set<string>();
  const svg = (id: string) => {
    const name = path.basename(theme.iconDefinitions[id].iconPath, ".svg");
    used.add(name);
    return name;
  };
  const table = (t: Record<string, string>) => Object.fromEntries(Object.entries(t).map(([k, id]) => [k.toLowerCase(), svg(id)]));
  const tables = {
    file: svg(theme.file),
    folder: svg(theme.folder),
    folderOpen: svg(theme.folderExpanded),
    names: table(theme.fileNames),
    exts: { ...table(theme.languageIds), ...table(theme.fileExtensions) },
    folders: table(theme.folderNames),
    foldersOpen: table(theme.folderNamesExpanded),
  };
  const read = (name: string) => readFileSync(path.join(dir, "icons", `${name}.svg`));
  return {
    name: "hipide-file-icons",
    resolveId: (id) => (id === "virtual:file-icons" ? "\0file-icons" : undefined),
    load: (id) => (id === "\0file-icons" ? `export default ${JSON.stringify(tables)}` : undefined),
    configureServer(server) {
      server.middlewares.use("/file-icons", (req, res, next) => {
        const name = /^\/([\w.-]+)\.svg/.exec(req.url ?? "")?.[1];
        if (!name || !used.has(name)) return next();
        res.setHeader("content-type", "image/svg+xml");
        res.end(read(name));
      });
    },
    generateBundle() {
      for (const name of used) this.emitFile({ type: "asset", fileName: `file-icons/${name}.svg`, source: read(name) });
      this.emitFile({ type: "asset", fileName: "file-icons/LICENSE.txt", source: readFileSync(path.join(dir, "LICENSE")) });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), fileIcons()],
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  server: {
    port: 5173,
    proxy: {
      "/api": target,
      "/ws": { target: target.replace(/^http/, "ws"), ws: true },
    },
  },
  build: { outDir: "dist", chunkSizeWarningLimit: 4000 },
});
