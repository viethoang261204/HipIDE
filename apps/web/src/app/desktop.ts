/** The bridge apps/desktop/src/preload.ts exposes; undefined in a browser. Newer members are optional: the window may be older than this page. */
export interface DesktopBridge {
  isDesktop: true;
  platform: string;
  pickFolder(): Promise<string | null>;
  setTitleBarTheme(theme: { color?: string; symbolColor?: string }): Promise<void>;
  notify?(n: { title: string; body?: string; threadId?: string; silent?: boolean }): Promise<void>;
  onOpenThread?(cb: (threadId: string) => void): () => void;
}

export const desktop = (): DesktopBridge | undefined => (window as { hipideDesktop?: DesktopBridge }).hipideDesktop;
