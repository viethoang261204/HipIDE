/**
 * Preload: exposes a tiny, safe bridge as `window.hipideDesktop`.
 * The web UI can detect the desktop shell with `"hipideDesktop" in window`
 * (e.g. to leave room for the Windows title-bar overlay: env(titlebar-area-*)).
 */
import { contextBridge, ipcRenderer } from "electron";

const api = {
  isDesktop: true as const,
  platform: process.platform,
  info: (): Promise<{ version: string; platform: string; serverUrl: string }> => ipcRenderer.invoke("hipide:info"),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("hipide:openExternal", url),
  /** native folder picker, resolves to an absolute path or null */
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("hipide:pickFolder"),
  setTitleBarTheme: (theme: { color?: string; symbolColor?: string }): Promise<void> => ipcRenderer.invoke("hipide:setTitleBarTheme", theme),
};

contextBridge.exposeInMainWorld("hipideDesktop", api);

// mark the document so CSS can adapt (drag region / overlay padding)
window.addEventListener("DOMContentLoaded", () => {
  document.documentElement.classList.add("is-desktop", `platform-${process.platform}`);
});
