import type { RelayClient } from "./client";

/**
 * Connects the page life cycle to a client: it sends and pushes the last edits when the page hides or unloads,
 * asks the browser to confirm a close while edits are not safe, checks the connection when the page shows again,
 * and connects again when the network returns.
 * It returns the function that removes the listeners. Call it from the editor layer, not from Node.
 */
export function attachBrowserHooks(client: RelayClient, win: Window = window): () => void {
  const doc = win.document;
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") void client.pushNow("hidden");
    else client.checkConnection();
  };
  const onPageHide = () => void client.pushNow("unload");
  const onBeforeUnload = (ev: BeforeUnloadEvent) => {
    if (!client.holdsUnstoredEdits()) return;
    ev.preventDefault();
    ev.returnValue = "";
  };
  // The handler exists only while the page holds edits: a page with a `beforeunload` handler can lose its place in the back/forward cache.
  let guarding = false;
  const guard = (on: boolean) => {
    if (on === guarding) return;
    guarding = on;
    if (on) win.addEventListener("beforeunload", onBeforeUnload);
    else win.removeEventListener("beforeunload", onBeforeUnload);
  };
  const stopEdits = client.on("edits", ({ unstored }) => guard(unstored));
  guard(client.holdsUnstoredEdits());
  const onOnline = () => client.reconnectNow();
  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("online", onOnline);
  return () => {
    stopEdits();
    guard(false);
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("online", onOnline);
  };
}
