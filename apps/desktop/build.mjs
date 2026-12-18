// Bundles the Electron main + preload scripts with esbuild → dist/*.cjs
import { build } from "esbuild";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: true,
  logLevel: "info",
  absWorkingDir: here,
};

await Promise.all([
  build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/main.cjs" }),
  build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist/preload.cjs" }),
]);

