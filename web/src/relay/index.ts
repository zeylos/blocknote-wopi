export {
  DEFAULT_MAX_UPDATE_BYTES,
  RelayClient,
  SeedLoadError,
  closeReasonFor,
  errorCodeOf,
  type CloseAction,
  type CloseReason,
  type ConflictState,
  type HostRecord,
  type PushResult,
  type PushStop,
  type RelayClientOptions,
  type RelayEvent,
  type RelayEvents,
  type RelayState,
  type RelayStatus,
  type SeedContext,
} from "./client";
export { MAX_ERROR_BODY_BYTES, readErrorBody } from "./errorBody";
export { attachBrowserHooks } from "./browser";
export { FrameError } from "./frames";
export { packUpdates } from "./pack";

/**
 * Builds the WebSocket URL from the configuration that /launch injects.
 * `origin` is the origin of the page (location.origin), `wsPath` and `fileId` come from the configuration.
 */
export function relayUrl(origin: string, wsPath: string, fileId: string): string {
  const u = new URL(wsPath, origin);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("room", fileId);
  return u.toString();
}

/** Builds the URL of `PUT /api/file` from `apiBase` of the configuration. */
export function fileUrl(origin: string, apiBase: string): string {
  return new URL(`${apiBase.replace(/\/$/, "")}/file`, origin).toString();
}
