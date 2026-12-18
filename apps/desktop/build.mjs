// Bundles the Electron main + preload scripts with esbuild → dist/*.cjs
import { build } from "esbuild";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));

if (!existsSync(join(here, "assets", "icon.png"))) {
  spawnSync(process.execPath, [join(here, "scripts", "gen-icon.mjs")], { stdio: "inherit" });
}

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

