/**
 * HipIDE for VS Code: embeds the HipIDE web UI (served by the local HipIDE server)
 * in an activity-bar webview view and/or an editor panel.
 *
 *  - health check on http://127.0.0.1:<hipide.port>/api/health
 *  - optional auto-start of the server from `hipide.repoPath` (node --import tsx apps/server/src/index.ts)
 *  - the UI is an <iframe> of `asExternalUri(serverUrl)` (works in Remote / Codespaces via port forwarding)
 *  - "Open current folder as project" → JSON-RPC `projects.create` over the server WebSocket
 */
import * as vscode from "vscode";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rpcCall } from "./ws-client";

const isWin = process.platform === "win32";

type ServerState =
  | { kind: "checking" }
  | { kind: "starting"; detail?: string }
  | { kind: "ready"; url: string; external: string }
  | { kind: "offline"; reason: string };

let output: vscode.OutputChannel;
let serverProc: ChildProcess | null = null;
let state: ServerState = { kind: "checking" };
let ensurePromise: Promise<ServerState> | null = null;
const stateListeners = new Set<() => void>();
/** bumps to force iframes to reload (e.g. after a project was created) */
let reloadNonce = 0;
let lastProjectId: string | null = null;

function cfg() {
  const c = vscode.workspace.getConfiguration("hipide");
  return {
    port: c.get<number>("port", 4317),
    autoStart: c.get<boolean>("autoStartServer", true),
    repoPath: c.get<string>("repoPath", "").trim(),
    nodePath: c.get<string>("nodePath", "").trim(),
  };
}

const localUrl = () => `http://127.0.0.1:${cfg().port}`;

function setState(s: ServerState) {
  state = s;
  stateListeners.forEach((f) => f());
}

function log(line: string) {
  output?.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
}

// ───────────────────────── server lifecycle ─────────────────────────

async function healthy(url: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(`${url}/api/health`, { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return !!body?.ok;
  } catch {
    return false;
  }
}

const isRepo = (p: string) =>
  !!p && fs.existsSync(path.join(p, "apps", "server", "src", "index.ts")) && fs.existsSync(path.join(p, "pnpm-workspace.yaml"));

function findRepo(ctx: vscode.ExtensionContext): string | null {
  const c = cfg();
  const candidates = [
    c.repoPath,
    process.env.HIPIDE_REPO ?? "",
    path.resolve(ctx.extensionPath, "..", ".."), // running from apps/vscode inside the repo
    ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
  ];
  for (const p of candidates) if (p && isRepo(p)) return p;
  return null;
}

function nodeBin() {
  return cfg().nodePath || (isWin ? "node.exe" : "node");
}

function runLogged(cmd: string, args: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    log(`$ ${cmd} ${args.join(" ")}  (cwd ${cwd})`);
    const p = spawn(cmd, args, { cwd, shell: isWin, env: process.env, windowsHide: true });
    p.stdout?.on("data", (b: Buffer) => output.append(b.toString()));
    p.stderr?.on("data", (b: Buffer) => output.append(b.toString()));
    p.on("error", (e) => {
      log(String(e));
      resolve(1);
    });
    p.on("exit", (code) => resolve(code ?? 1));
  });
}

async function startServer(ctx: vscode.ExtensionContext): Promise<ServerState> {
  const repo = findRepo(ctx);
  if (!repo) {
    return {
      kind: "offline",
      reason: "Không tìm thấy mã nguồn HipIDE. Đặt `hipide.repoPath` tới thư mục repo HipIDE (chứa apps/server), hoặc tự chạy `pnpm dev:server`.",
    };
  }
  const check = spawnSync(nodeBin(), ["--version"], { encoding: "utf8", windowsHide: true });
  if (check.status !== 0) {
    return { kind: "offline", reason: "Không tìm thấy Node.js (cần Node 24+). Cài Node hoặc đặt `hipide.nodePath`." };
  }

  const webDist = path.join(repo, "apps", "web", "dist");
  if (!fs.existsSync(path.join(webDist, "index.html"))) {
    setState({ kind: "starting", detail: "Đang build giao diện web lần đầu…" });
    const code = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "HipIDE: build giao diện web (lần đầu)…" },
      () => runLogged("pnpm", ["--filter", "@hipide/web", "build"], repo),
    );
    if (code !== 0 || !fs.existsSync(path.join(webDist, "index.html"))) {
      output.show(true);
      return { kind: "offline", reason: `Build web thất bại (exit ${code}). Xem Output → HipIDE. Chạy thủ công: pnpm --filter @hipide/web build` };
    }
  }

  const port = cfg().port;
  const url = localUrl();
  setState({ kind: "starting", detail: `Đang khởi động server trên cổng ${port}…` });
  log(`starting server from ${repo} on ${url}`);
  const proc = spawn(nodeBin(), ["--import", "tsx", path.join("src", "index.ts")], {
    cwd: path.join(repo, "apps", "server"),
    env: { ...process.env, HIPIDE_PORT: String(port), HIPIDE_HOST: "127.0.0.1", HIPIDE_WEB_DIST: webDist, ELECTRON_RUN_AS_NODE: undefined },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  serverProc = proc;
  const tail: string[] = [];
  const onOut = (b: Buffer) => {
    const s = b.toString();
    output.append(s);
    for (const l of s.split(/\r?\n/)) if (l.trim()) (tail.push(l), tail.length > 20 && tail.shift());
  };
  proc.stdout?.on("data", onOut);
  proc.stderr?.on("data", onOut);
  proc.on("error", (e) => log(`server spawn error: ${e.message}`));
  proc.on("exit", (code, signal) => {
    log(`server exited code=${code} signal=${signal}`);
    if (serverProc === proc) {
      serverProc = null;
      if (state.kind === "ready") setState({ kind: "offline", reason: `Server HipIDE đã dừng (exit ${code ?? signal}).` });
    }
  });

  const end = Date.now() + 90_000;
  while (Date.now() < end) {
    if (proc.exitCode !== null) break;
    if (await healthy(url)) return readyState(url);
    await new Promise((r) => setTimeout(r, 400));
  }
  stopServer();
  output.show(true);
  return { kind: "offline", reason: `Server không khởi động được.\n${tail.slice(-8).join("\n")}` };
}

async function readyState(url: string): Promise<ServerState> {
  let external = url;
  try {
    external = (await vscode.env.asExternalUri(vscode.Uri.parse(url))).toString(true);
  } catch {
    /* keep local url */
  }
  return { kind: "ready", url, external: external.replace(/\/+$/, "") };
}

function ensureServer(ctx: vscode.ExtensionContext, opts: { start?: boolean } = {}): Promise<ServerState> {
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    if (state.kind !== "ready") setState({ kind: "checking" });
    const url = localUrl();
    let next: ServerState;
    if (await healthy(url)) next = await readyState(url);
    else if (opts.start || cfg().autoStart) next = await startServer(ctx);
    else next = { kind: "offline", reason: `Không có HipIDE server ở ${url}. Chạy \`pnpm dev:server\` hoặc bật \`hipide.autoStartServer\`.` };
    setState(next);
    return next;
  })().finally(() => {
    ensurePromise = null;
  });
  return ensurePromise;
}

function stopServer() {
  const p = serverProc;
  serverProc = null;
  if (!p || p.exitCode !== null || !p.pid) return;
  try {
    if (isWin) spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true });
    else p.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

// ───────────────────────── webview HTML ─────────────────────────

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function renderHtml(webview: vscode.Webview, compact: boolean): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const frameOrigins = new Set<string>(["http://127.0.0.1:*", "http://localhost:*"]);
  if (state.kind === "ready") {
    try {
      frameOrigins.add(new URL(state.external).origin);
    } catch {
      /* ignore */
    }
  }
  const csp = [
    "default-src 'none'",
    `frame-src ${[...frameOrigins].join(" ")}`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join("; ");

  let body: string;
  if (state.kind === "ready") {
    const src = new URL(state.external);
    src.searchParams.set("embed", compact ? "vscode-sidebar" : "vscode");
    if (lastProjectId) src.searchParams.set("project", lastProjectId);
    src.searchParams.set("_", String(reloadNonce));
    body = `<iframe id="f" src="${esc(src.toString())}" allow="clipboard-read; clipboard-write" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"></iframe>`;
  } else {
    const busy = state.kind === "checking" || state.kind === "starting";
    const title = state.kind === "checking" ? "Đang kết nối HipIDE…" : state.kind === "starting" ? "Đang khởi động HipIDE…" : "HipIDE server chưa chạy";
    const detail = state.kind === "starting" ? (state.detail ?? "") : state.kind === "offline" ? state.reason : localUrl();
    body = `<div class="c">
      <div class="logo">&lt;H&gt;</div>
      <div class="t">${esc(title)}</div>
      ${busy ? '<div class="bar"><i></i></div>' : ""}
      <pre class="d">${esc(detail)}</pre>
      ${
        busy
          ? ""
          : `<div class="row"><button id="start">Khởi động server</button><button id="retry" class="sec">Thử lại</button><button id="settings" class="sec">Cài đặt</button></div>`
      }
    </div>`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--vscode-editor-background,#191a1d);color:var(--vscode-foreground,#e4e5e8);font-family:var(--vscode-font-family,system-ui)}
  iframe{border:0;width:100%;height:100%;display:block;background:#191a1d}
  .c{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:16px;box-sizing:border-box;text-align:center}
  .logo{display:flex;align-items:center;justify-content:center;font-weight:800;font-size:22px;color:#e4e5e8}
  .t{font-weight:600;font-size:13px}
  .d{white-space:pre-wrap;font-family:inherit;font-size:12px;opacity:.75;max-width:420px;margin:0}
  .bar{width:140px;height:3px;border-radius:3px;background:rgba(127,127,127,.25);overflow:hidden}
  .bar i{display:block;height:100%;width:40%;background:#86a9d4;animation:m 1.2s ease-in-out infinite}
  @keyframes m{0%{transform:translateX(-100%)}100%{transform:translateX(250%)}}
  .row{display:flex;gap:6px;flex-wrap:wrap;justify-content:center}
  button{border:0;border-radius:4px;padding:5px 10px;cursor:pointer;font:inherit;font-size:12px;background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
  button:hover{background:var(--vscode-button-hoverBackground)}
  button.sec{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
</style></head><body>${body}
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  for (const id of ["start","retry","settings"]) {
    const b = document.getElementById(id);
    if (b) b.addEventListener("click", () => vscode.postMessage({ type: id }));
  }
</script>
</body></html>`;
}

function bindWebview(ctx: vscode.ExtensionContext, webview: vscode.Webview, compact: boolean, disposables: vscode.Disposable[]) {
  webview.options = { enableScripts: true, localResourceRoots: [] };
  let lastKey = "";
  const update = () => {
    // avoid reloading the iframe (and losing UI state) when nothing relevant changed
    const key = state.kind === "ready" ? `ready:${state.external}:${reloadNonce}` : JSON.stringify(state);
    if (key === lastKey) return;
    lastKey = key;
    webview.html = renderHtml(webview, compact);
  };
  stateListeners.add(update);
  disposables.push({ dispose: () => stateListeners.delete(update) });
  disposables.push(
    webview.onDidReceiveMessage((m: { type?: string }) => {
      if (m.type === "start") void ensureServer(ctx, { start: true });
      else if (m.type === "retry") void ensureServer(ctx);
      else if (m.type === "settings") void vscode.commands.executeCommand("workbench.action.openSettings", "hipide");
    }),
  );
  update();
  void ensureServer(ctx);
}

// ───────────────────────── views ─────────────────────────

class SidebarProvider implements vscode.WebviewViewProvider {
  constructor(private ctx: vscode.ExtensionContext) {}
  resolveWebviewView(view: vscode.WebviewView): void {
    const disposables: vscode.Disposable[] = [];
    bindWebview(this.ctx, view.webview, true, disposables);
    view.onDidDispose(() => disposables.forEach((d) => d.dispose()));
  }
}

let panel: vscode.WebviewPanel | null = null;

function openPanel(ctx: vscode.ExtensionContext) {
  if (panel) {
    panel.reveal(vscode.ViewColumn.Active);
    return;
  }
  panel = vscode.window.createWebviewPanel("hipide.panel", "HipIDE", vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [],
  });
  panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, "media", "icon.svg");
  const disposables: vscode.Disposable[] = [];
  bindWebview(ctx, panel.webview, false, disposables);
  panel.onDidDispose(() => {
    disposables.forEach((d) => d.dispose());
    panel = null;
  });
}

async function openFolderAsProject(ctx: vscode.ExtensionContext, uri?: vscode.Uri) {
  let folder = uri?.scheme === "file" ? uri : undefined;
  if (!folder) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) folder = folders[0].uri;
    else if (folders.length > 1) {
      const pick = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Chọn thư mục để mở thành project HipIDE" });
      folder = pick?.uri;
    } else {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "Mở trong HipIDE" });
      folder = picked?.[0];
    }
  }
  if (!folder) return;
  if (vscode.env.remoteName) {
    // the server runs next to the extension host, so remote paths are fine as long as the server is remote too
    log(`remote workspace (${vscode.env.remoteName}): using ${folder.fsPath}`);
  }
  const st = await ensureServer(ctx, { start: true });
  if (st.kind !== "ready") {
    void vscode.window.showErrorMessage(`HipIDE: ${st.kind === "offline" ? st.reason : "server chưa sẵn sàng"}`);
    return;
  }
  try {
    const rootPath = folder.fsPath;
    const existing = await rpcCall<Array<{ id: string; name: string; rootPath: string }>>(st.url, "projects.list", {});
    const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
    let project = existing.find((p) => (isWin ? norm(p.rootPath) === norm(rootPath) : path.resolve(p.rootPath) === path.resolve(rootPath)));
    if (!project) project = await rpcCall<{ id: string; name: string; rootPath: string }>(st.url, "projects.create", { rootPath, name: path.basename(rootPath) });
    lastProjectId = project.id;
    reloadNonce++;
    stateListeners.forEach((f) => f());
    openPanel(ctx);
    void vscode.window.showInformationMessage(`HipIDE: đã mở project "${project.name}". Chọn nó trong danh sách project nếu chưa được chọn.`);
  } catch (e) {
    void vscode.window.showErrorMessage(`HipIDE: không tạo được project – ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ───────────────────────── activation ─────────────────────────

export function activate(ctx: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel("HipIDE");
  ctx.subscriptions.push(output);

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider("hipide.sidebar", new SidebarProvider(ctx), {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("hipide.open", () => openPanel(ctx)),
    vscode.commands.registerCommand("hipide.openFolderAsProject", (uri?: vscode.Uri) => openFolderAsProject(ctx, uri)),
    vscode.commands.registerCommand("hipide.startServer", async () => {
      const st = await ensureServer(ctx, { start: true });
      if (st.kind === "ready") void vscode.window.showInformationMessage(`HipIDE server đang chạy ở ${st.url}`);
      else if (st.kind === "offline") void vscode.window.showErrorMessage(`HipIDE: ${st.reason}`);
    }),
    vscode.commands.registerCommand("hipide.stopServer", () => {
      if (!serverProc) {
        void vscode.window.showInformationMessage("HipIDE: server không do extension khởi động nên không dừng được từ đây.");
        return;
      }
      stopServer();
      setState({ kind: "offline", reason: "Server đã dừng." });
    }),
    vscode.commands.registerCommand("hipide.openInBrowser", async () => {
      const st = await ensureServer(ctx);
      if (st.kind === "ready") void vscode.env.openExternal(vscode.Uri.parse(st.external));
    }),
    vscode.commands.registerCommand("hipide.reload", () => {
      reloadNonce++;
      void ensureServer(ctx).then(() => stateListeners.forEach((f) => f()));
    }),
    vscode.commands.registerCommand("hipide.showLogs", () => output.show()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("hipide.port")) void ensureServer(ctx);
    }),
    { dispose: stopServer },
  );
}

export function deactivate() {
  stopServer();
}
