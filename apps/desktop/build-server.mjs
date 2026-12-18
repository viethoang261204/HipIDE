// Builds everything the installed app needs to run without the repo:
//   bundle/server/dist/index.mjs   the server, bundled
//   bundle/server/node(.exe)       the Node.js runtime it runs on
//   bundle/server/node_modules     native packages that cannot be bundled
//   bundle/web                     the built web UI
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "server");
const web = join(here, "..", "web", "dist");
const out = join(here, "bundle");
const plat = `${process.platform}-${process.arch}`;
if (!existsSync(join(web, "index.html"))) throw new Error("Run `pnpm build` first (apps/web/dist is missing)");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "server", "dist"), { recursive: true });

await build({
  entryPoints: [join(server, "src", "index.ts")],
  outfile: join(out, "server", "dist", "index.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["@lydell/node-pty"],
  banner: {
    js: `import { createRequire as __hipRequire } from "node:module"; import { fileURLToPath as __hipPath } from "node:url";
globalThis.require ??= __hipRequire(import.meta.url); globalThis.__filename ??= __hipPath(import.meta.url); globalThis.__dirname ??= __hipPath(new URL(".", import.meta.url));`,
  },
  logLevel: "warning",
});

const { version } = JSON.parse(readFileSync(join(server, "package.json"), "utf8"));
writeFileSync(join(out, "server", "package.json"), JSON.stringify({ name: "hipide-server", version, private: true, type: "module" }));

// native packages: resolve platform packages next to their parent (pnpm layout)
const copy = (dir, name) => cpSync(realpathSync(dir), join(out, "server", "node_modules", name), { recursive: true, dereference: true });
const scope = (pkg) => dirname(realpathSync(join(server, "node_modules", pkg)));
copy(join(scope("@lydell/node-pty"), "node-pty"), "@lydell/node-pty");
copy(join(scope("@lydell/node-pty"), `node-pty-${plat}`), `@lydell/node-pty-${plat}`);
copy(join(scope("@anthropic-ai/claude-agent-sdk"), `claude-agent-sdk-${plat}`), `@anthropic-ai/claude-agent-sdk-${plat}`);

cpSync(process.execPath, join(out, "server", process.platform === "win32" ? "node.exe" : "node"));
cpSync(web, join(out, "web"), { recursive: true });
createRequire(join(out, "server", "dist", "index.mjs")).resolve("@lydell/node-pty");
console.log("server bundle written to", out);
