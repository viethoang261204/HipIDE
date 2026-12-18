/** Guess a Monaco language id from a file path. */
const BY_EXT: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json", webmanifest: "json",
  md: "markdown", mdx: "markdown", markdown: "markdown",
  css: "css", scss: "scss", sass: "scss", less: "less",
  html: "html", htm: "html", xhtml: "html", vue: "html", svelte: "html", astro: "html",
  xml: "xml", svg: "xml", xsd: "xml", xsl: "xml", plist: "xml", csproj: "xml", fsproj: "xml", vbproj: "xml", props: "xml", targets: "xml",
  yml: "yaml", yaml: "yaml",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini", properties: "ini", editorconfig: "ini", env: "ini",
  py: "python", pyw: "python", pyi: "python",
  rb: "ruby", erb: "ruby", rake: "ruby", gemspec: "ruby",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", sc: "scala",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp", ino: "cpp",
  cs: "csharp", csx: "csharp", fs: "fsharp", fsx: "fsharp", vb: "vb",
  php: "php", phtml: "php", swift: "swift", m: "objective-c", mm: "objective-c",
  dart: "dart", lua: "lua", r: "r", jl: "julia", pl: "perl", pm: "perl",
  sh: "shell", bash: "shell", zsh: "shell", fish: "shell", ksh: "shell",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  bat: "bat", cmd: "bat",
  sql: "sql", prisma: "graphql", graphql: "graphql", gql: "graphql",
  dockerfile: "dockerfile", tf: "hcl", hcl: "hcl",
  ex: "elixir", exs: "elixir", clj: "clojure", cljs: "clojure", edn: "clojure",
  coffee: "coffeescript", pug: "pug", jade: "pug", hbs: "handlebars", handlebars: "handlebars",
  twig: "twig", liquid: "liquid", sol: "sol", proto: "protobuf", rst: "restructuredtext",
  tex: "latex", cls: "latex", sty: "latex", txt: "plaintext", log: "plaintext",
  csv: "plaintext", tsv: "plaintext", lock: "plaintext",
};

const BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile", "containerfile": "dockerfile", makefile: "makefile", gnumakefile: "makefile",
  ".gitignore": "ignore", ".dockerignore": "ignore", ".npmignore": "ignore", ".prettierignore": "ignore", ".eslintignore": "ignore",
  ".env": "ini", ".npmrc": "ini", ".gitconfig": "ini", ".gitattributes": "ini", ".editorconfig": "ini",
  ".bashrc": "shell", ".zshrc": "shell", ".profile": "shell", ".bash_profile": "shell",
  gemfile: "ruby", rakefile: "ruby", podfile: "ruby", vagrantfile: "ruby", "cmakelists.txt": "cmake",
  "tsconfig.json": "json", "jsconfig.json": "json", ".babelrc": "json", ".eslintrc": "json", ".prettierrc": "json",
};

export function guessLanguage(p: string): string {
  const name = (p.split("/").pop() ?? p).toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith(".env")) return "ini";
  if (name.startsWith("dockerfile")) return "dockerfile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  return BY_EXT[name.slice(dot + 1)] ?? "plaintext";
}
