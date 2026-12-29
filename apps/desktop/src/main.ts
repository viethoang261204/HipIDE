/**
 * HipIDE desktop shell (Electron).
 *  - single instance
 *  - reuses a HipIDE server already running on the default port, otherwise spawns one
 *    (`node --import tsx apps/server/src/index.ts`) on a free port
 *  - builds the web UI once if apps/web/dist is missing (splash window while waiting)
 *  - frameless-ish window loading the server URL, external links → default browser (OAuth)
 *  - tray icon (Show / Quit), server is killed on quit
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, shell, Tray, type MenuItemConstructorOptions } from "electron";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, type WriteStream } from "node:fs";
import net from "node:net";
import path from "node:path";

const DEFAULT_PORT = 4317;
const HOST = "127.0.0.1";
const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

let mainWindow: BrowserWindow | null = null;
let splash: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: ChildProcess | null = null;
let serverLog: WriteStream | null = null;
let serverUrl = "";
let quitting = false;
let trayHintShown = false;

// ───────────────────────── paths / prefs ─────────────────────────

const assetsDir = path.join(__dirname, "..", "assets");
const prefsFile = () => path.join(app.getPath("userData"), "desktop-prefs.json");

interface Prefs {
  repoPath?: string;
  bounds?: { x?: number; y?: number; width: number; height: number; maximized?: boolean };
}
function readPrefs(): Prefs {
  try {
    return JSON.parse(readFileSync(prefsFile(), "utf8")) as Prefs;
  } catch {
    return {};
  }
}
function writePrefs(p: Prefs) {
  try {
    mkdirSync(path.dirname(prefsFile()), { recursive: true });
    writeFileSync(prefsFile(), JSON.stringify({ ...readPrefs(), ...p }, null, 2));
  } catch {
    /* ignore */
  }
}

/** Self-contained server shipped with the installed app (see build-server.mjs), null when running from the repo. */
function bundledServer(): { dir: string; node: string; web: string } | null {
  if (!app.isPackaged) return null;
  const dir = path.join(process.resourcesPath, "server");
  return existsSync(path.join(dir, "dist", "index.mjs")) ? { dir, node: path.join(dir, isWin ? "node.exe" : "node"), web: path.join(process.resourcesPath, "web") } : null;
}

const isRepo = (p: string) => existsSync(path.join(p, "apps", "server", "src", "index.ts")) && existsSync(path.join(p, "pnpm-workspace.yaml"));

/** Locate the HipIDE monorepo (server sources + node_modules). */
async function findRepo(): Promise<string | null> {
  const candidates = [
    process.env.HIPIDE_REPO,
    readPrefs().repoPath,
    path.resolve(__dirname, "..", "..", ".."), // apps/desktop/dist → repo
    path.resolve(app.getAppPath(), "..", ".."),
    process.resourcesPath ? path.join(process.resourcesPath, "hipide") : undefined,
    process.cwd(),
  ].filter((x): x is string => !!x);
  for (const c of candidates) if (isRepo(c)) return c;

  // packaged app without bundled server: ask the user once
  const res = await dialog.showOpenDialog({
    title: "Chọn thư mục mã nguồn HipIDE (chứa apps/server)",
    properties: ["openDirectory"],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  const picked = res.filePaths[0];
  if (!isRepo(picked)) {
    dialog.showErrorBox("HipIDE", `Thư mục "${picked}" không phải repo HipIDE (thiếu apps/server/src/index.ts).`);
    return null;
  }
  writePrefs({ repoPath: picked });
  return picked;
}

// ───────────────────────── networking helpers ─────────────────────────

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, HOST);
  });
}

async function findFreePort(start: number): Promise<number> {
  for (let p = start; p < start + 100; p++) if (await portFree(p)) return p;
  // let the OS choose
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, HOST, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : start;
      srv.close(() => resolve(port));
    });
  });
}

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

async function waitHealthy(url: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await healthy(url)) return true;
    if (server && server.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// ───────────────────────── splash ─────────────────────────

function splashHtml(status: string) {
  const logo = readFileSync(path.join(assetsDir, "logo-mark.png")).toString("base64");
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#1f1f1f;color:#e4e5e8;font-family:"Segoe UI",system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
  .w{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px}
  img{width:190px}
  .s{font-size:12px;color:#a0a3ab;min-height:16px;text-align:center;max-width:320px}
  </style></head><body><div class="w"><img alt="HipIDE" src="data:image/png;base64,${logo}"><div class="s" id="s">${status}</div></div></body></html>`;
}

function showSplash(status: string) {
  splash = new BrowserWindow({
    width: 420,
    height: 300,
    frame: false,
    resizable: false,
    movable: true,
    show: false,
    center: true,
    backgroundColor: "#1f1f1f",
    icon: path.join(assetsDir, "icon.png"),
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml(status))}`);
  splash.once("ready-to-show", () => splash?.show());
}

function setSplashStatus(status: string) {
  if (!splash || splash.isDestroyed()) return;
  void splash.webContents.executeJavaScript(`document.getElementById('s').textContent=${JSON.stringify(status)}`).catch(() => {});
}

function closeSplash() {
  if (splash && !splash.isDestroyed()) splash.destroy();
  splash = null;
}

// ───────────────────────── web build + server ─────────────────────────

function runCmd(cmd: string, args: string[], cwd: string, onLine: (l: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd, shell: isWin, env: process.env, windowsHide: true });
    const feed = (b: Buffer) =>
      b
        .toString()
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .forEach(onLine);
    p.stdout?.on("data", feed);
    p.stderr?.on("data", feed);
    p.on("error", (e) => {
      onLine(String(e));
      resolve(1);
    });
    p.on("exit", (code) => resolve(code ?? 1));
  });
}

async function ensureWebBuilt(repo: string): Promise<string | null> {
  const dist = path.join(repo, "apps", "web", "dist");
  if (existsSync(path.join(dist, "index.html"))) return dist;
  setSplashStatus("Đang build giao diện web lần đầu (pnpm --filter @hipide/web build)…");
  let last = "";
  const code = await runCmd("pnpm", ["--filter", "@hipide/web", "build"], repo, (l) => {
    last = l;
    setSplashStatus(`Đang build giao diện web… ${l.slice(0, 80)}`);
  });
  if (code !== 0 || !existsSync(path.join(dist, "index.html"))) {
    dialog.showErrorBox("HipIDE", `Build giao diện web thất bại (exit ${code}).\n${last}\n\nChạy thủ công: pnpm --filter @hipide/web build`);
    return null;
  }
  return dist;
}

function nodeBinary(): string {
  if (process.env.HIPIDE_NODE) return process.env.HIPIDE_NODE;
  return isWin ? "node.exe" : "node";
}

async function startServer(repo: string | null, webDist: string): Promise<string | null> {
  // Reuse an already running HipIDE server (CLI / VS Code extension) on the default port
  const envPort = Number(process.env.HIPIDE_PORT) || DEFAULT_PORT;
  const existing = `http://${HOST}:${envPort}`;
  if (await healthy(existing)) return existing;

  const port = await findFreePort(envPort);
  const url = `http://${HOST}:${port}`;
  const bundle = bundledServer();
  const serverDir = bundle ? bundle.dir : path.join(repo!, "apps", "server");
  const node = bundle ? bundle.node : nodeBinary();
  const logDir = path.join(app.getPath("userData"), "logs");
  mkdirSync(logDir, { recursive: true });
  serverLog = createWriteStream(path.join(logDir, "server.log"), { flags: "a" });
  serverLog.write(`\n──── ${new Date().toISOString()} starting server on ${url}\n`);

  const check = spawnSync(node, ["--version"], { encoding: "utf8", windowsHide: true });
  if (check.status !== 0) {
    dialog.showErrorBox("HipIDE", "Không tìm thấy Node.js (cần Node 24+) trong PATH.\nCài Node.js hoặc đặt biến môi trường HIPIDE_NODE trỏ tới node.");
    return null;
  }

  setSplashStatus(`Đang khởi động server (cổng ${port})…`);
  server = spawn(node, bundle ? [path.join("dist", "index.mjs")] : ["--import", "tsx", path.join("src", "index.ts")], {
    cwd: serverDir,
    env: {
      ...process.env,
      HIPIDE_PORT: String(port),
      HIPIDE_HOST: HOST,
      HIPIDE_WEB_DIST: webDist,
      HIPIDE_DESKTOP: "1",
      ELECTRON_RUN_AS_NODE: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const tail: string[] = [];
  const onOut = (b: Buffer) => {
    serverLog?.write(b);
    for (const l of b.toString().split(/\r?\n/)) if (l.trim()) tail.push(l), tail.length > 30 && tail.shift();
  };
  server.stdout?.on("data", onOut);
  server.stderr?.on("data", onOut);
  server.on("exit", (code, signal) => {
    serverLog?.write(`──── server exited code=${code} signal=${signal}\n`);
    server = null;
    if (quitting) return;
    void dialog
      .showMessageBox({
        type: "error",
        title: "HipIDE",
        message: "Server HipIDE đã dừng bất ngờ.",
        detail: tail.slice(-12).join("\n"),
        buttons: ["Khởi động lại", "Thoát"],
        defaultId: 0,
      })
      .then(async ({ response }) => {
        if (response !== 0) return app.quit();
        const u = await startServer(repo, webDist);
        if (u) {
          serverUrl = u;
          void mainWindow?.loadURL(u);
        }
      });
  });

  const ok = await waitHealthy(url, 90_000);
  if (!ok) {
    dialog.showErrorBox("HipIDE", `Server không khởi động được.\n\n${tail.slice(-15).join("\n")}\n\nLog: ${path.join(logDir, "server.log")}`);
    killServer();
    return null;
  }
  return url;
}

function killServer() {
  const p = server;
  server = null;
  if (!p || p.exitCode !== null || !p.pid) return;
  try {
    if (isWin) spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { windowsHide: true });
    else p.kill("SIGTERM");
  } catch {
    /* ignore */
  }
}

// ───────────────────────── windows ─────────────────────────

function isInternal(url: string) {
  try {
    const u = new URL(url);
    const s = new URL(serverUrl);
    return u.origin === s.origin;
  } catch {
    return false;
  }
}

function openExternal(url: string) {
  if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url);
}

function createMainWindow(url: string) {
  const prefs = readPrefs();
  const b = prefs.bounds;
  mainWindow = new BrowserWindow({
    width: b?.width ?? 1440,
    height: b?.height ?? 900,
    x: b?.x,
    y: b?.y,
    minWidth: 900,
    minHeight: 560,
    show: false,
    title: "HipIDE",
    backgroundColor: "#1f1f1f",
    icon: path.join(assetsDir, "icon.png"),
    titleBarStyle: "hidden",
    ...(isMac
      ? { trafficLightPosition: { x: 12, y: 12 } }
      : { titleBarOverlay: { color: "#181818", symbolColor: "#cccccc", height: 34 } }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      // keep timers running while hidden in the tray, so "done" notifications arrive on time
      backgroundThrottling: false,
    },
  });
  if (b?.maximized) mainWindow.maximize();

  const wc = mainWindow.webContents;
  wc.setWindowOpenHandler(({ url: target }) => {
    if (isInternal(target)) {
      // attachments / internal pages: open as a child window
      return { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, backgroundColor: "#1f1f1f" } };
    }
    openExternal(target);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, target) => {
    if (!isInternal(target)) {
      e.preventDefault();
      openExternal(target);
    }
  });
  wc.on("before-input-event", (_e, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F12" || (input.control && input.shift && input.key.toLowerCase() === "i")) wc.toggleDevTools();
    if (input.key === "F5" || (input.control && input.key.toLowerCase() === "r" && !input.shift)) wc.reload();
  });
  wc.on("did-fail-load", (_e, code, desc, failedUrl) => {
    if (code === -3) return; // aborted
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(serverUrl || failedUrl);
    }, 1500);
    console.warn("load failed", code, desc);
  });

  mainWindow.once("ready-to-show", () => {
    closeSplash();
    mainWindow?.show();
    mainWindow?.focus();
  });

  const saveBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const maximized = mainWindow.isMaximized();
    const nb = maximized ? (readPrefs().bounds ?? mainWindow.getNormalBounds()) : mainWindow.getBounds();
    writePrefs({ bounds: { ...nb, maximized } });
  };
  mainWindow.on("focus", () => mainWindow?.flashFrame(false));
  mainWindow.on("resized", saveBounds);
  mainWindow.on("moved", saveBounds);
  mainWindow.on("maximize", saveBounds);
  mainWindow.on("unmaximize", saveBounds);

  mainWindow.on("close", (e) => {
    if (quitting || !tray) return;
    // keep agents running in the background: hide to tray
    e.preventDefault();
    saveBounds();
    mainWindow?.hide();
    if (!trayHintShown && isWin) {
      trayHintShown = true;
      tray.displayBalloon({ title: "HipIDE vẫn đang chạy", content: "Các agent tiếp tục làm việc. Nhấp biểu tượng khay để mở lại, hoặc chọn Quit để thoát.", iconType: "info" });
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  void mainWindow.loadURL(url);
}

function showMain() {
  if (!mainWindow) {
    if (serverUrl) createMainWindow(serverUrl);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(assetsDir, isMac ? "tray.png" : "tray@2x.png"));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16 }));
  tray.setToolTip("HipIDE");
  const menu = Menu.buildFromTemplate([
    { label: "Show HipIDE", click: showMain },
    { label: "Mở trong trình duyệt", click: () => serverUrl && void shell.openExternal(serverUrl) },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on("click", showMain);
  tray.on("double-click", showMain);
}

function buildAppMenu() {
  if (!isMac) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ───────────────────────── IPC (preload bridge) ─────────────────────────

ipcMain.handle("hipide:info", () => ({ version: app.getVersion(), platform: process.platform, serverUrl }));
ipcMain.handle("hipide:openExternal", (_e, url: string) => openExternal(String(url)));
ipcMain.handle("hipide:pickFolder", async () => {
  const res = await dialog.showOpenDialog(mainWindow ?? (undefined as unknown as BrowserWindow), { properties: ["openDirectory", "createDirectory"] });
  return res.canceled ? null : (res.filePaths[0] ?? null);
});
// kept until closed, otherwise the click handler is garbage collected with the notification
const notifications = new Set<Notification>();
ipcMain.handle("hipide:notify", (_e, n: { title?: unknown; body?: unknown; threadId?: unknown; silent?: unknown }) => {
  if (!Notification.isSupported()) return;
  const note = new Notification({ title: String(n.title ?? "HipIDE").slice(0, 200), body: n.body ? String(n.body).slice(0, 400) : undefined, silent: !!n.silent, icon: path.join(assetsDir, "icon.png") });
  const threadId = typeof n.threadId === "string" ? n.threadId : null;
  notifications.add(note);
  note.on("click", () => {
    notifications.delete(note);
    showMain();
    if (threadId) mainWindow?.webContents.send("hipide:openThread", threadId);
  });
  note.on("close", () => notifications.delete(note));
  note.show();
  if (mainWindow && !mainWindow.isFocused()) mainWindow.flashFrame(true);
});
ipcMain.handle("hipide:setTitleBarTheme", (_e, theme: { color?: string; symbolColor?: string }) => {
  if (!mainWindow || isMac) return;
  try {
    mainWindow.setTitleBarOverlay({ color: theme.color ?? "#181818", symbolColor: theme.symbolColor ?? "#cccccc", height: 34 });
  } catch {
    /* overlay not enabled */
  }
});

// ───────────────────────── lifecycle ─────────────────────────

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId("com.hipide.app");
  nativeTheme.themeSource = "dark";

  app.on("second-instance", () => showMain());

  app.on("before-quit", () => {
    quitting = true;
  });
  app.on("will-quit", () => {
    killServer();
    serverLog?.end();
  });
  app.on("window-all-closed", () => {
    if (!tray) app.quit();
  });
  app.on("activate", () => showMain());

  process.on("exit", killServer);
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      quitting = true;
      killServer();
      app.quit();
    });

  void app.whenReady().then(async () => {
    buildAppMenu();
    showSplash("Đang khởi động…");
    try {
      // fast path: a server is already up
      const envPort = Number(process.env.HIPIDE_PORT) || DEFAULT_PORT;
      let url: string | null = (await healthy(`http://${HOST}:${envPort}`)) ? `http://${HOST}:${envPort}` : null;
      if (!url) {
        const bundle = bundledServer();
        const repo = bundle ? null : await findRepo();
        if (!bundle && !repo) return app.quit();
        const dist = bundle ? bundle.web : await ensureWebBuilt(repo!);
        if (!dist) return app.quit();
        url = await startServer(repo, dist);
      }
      if (!url) return app.quit();
      serverUrl = url;
      createTray();
      createMainWindow(url);
      if (process.env.HIPIDE_SMOKE_TEST) {
        mainWindow?.webContents.once("did-finish-load", () => {
          console.log(`[hipide-desktop] smoke ok ${url}`);
          quitting = true;
          setTimeout(() => app.quit(), 500);
        });
      }
    } catch (e) {
      closeSplash();
      dialog.showErrorBox("HipIDE", `Lỗi khởi động: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      app.quit();
    }
  });
}
