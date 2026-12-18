/**
 * Google connector contract. FROZEN during the parallel build.
 * Implemented in connectors/google/index.ts (export function createGoogleConnector(ctx): GoogleConnector).
 * Consumed by connectors/index.ts (ConnectorService + RPC).
 */
import type { ID, ResolvedLink } from "@hipide/shared";

export interface GoogleConnector {
  /** docs.google.com / drive.google.com / sheets / slides / googleusercontent links */
  canHandle(url: string): boolean;
  /**
   * Fetch the file behind a link using each connected Google account in turn
   * (preferConnectorId first) until one has access. Docs→markdown, Sheets→CSV/markdown tables,
   * Slides→text, PDFs/Office→extracted text, plain files→text.
   * Throws RpcError("no_access", "...accounts tried: a@x, b@y") when none can read it.
   */
  resolve(url: string, opts: { preferConnectorId?: ID; maxChars: number }): Promise<ResolvedLink>;
  /** begin OAuth for a NEW google account; returns consent URL. On callback a Connector(kind:"google") is created/updated and "connector.updated" emitted. */
  startAuth(): Promise<{ url: string }>;
  getConfig(): { configured: boolean; redirectUri: string };
  setConfig(input: { clientId?: string; clientSecret?: string }): { configured: boolean; redirectUri: string };
}
