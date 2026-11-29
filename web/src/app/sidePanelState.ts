import { useSyncExternalStore } from "react";

/** Below this width the panel covers the document. `sidePanel.css` has the same value. */
const NARROW_QUERY = "(max-width: 1099px)";

function subscribe(onChange: () => void): () => void {
  const list = typeof matchMedia === "function" ? matchMedia(NARROW_QUERY) : null;
  list?.addEventListener("change", onChange);
  return () => list?.removeEventListener("change", onChange);
}

const snapshot = (): boolean => (typeof matchMedia === "function" ? matchMedia(NARROW_QUERY).matches : false);

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

export type PanelView = "toc";

const PANEL_KEY = "blocknote-wopi.panel";
const VIEWS: readonly string[] = ["toc"] satisfies readonly PanelView[];

export function readPanel(): PanelView | null {
  try {
    const stored = globalThis.localStorage?.getItem(PANEL_KEY) ?? "";
    return VIEWS.includes(stored) ? (stored as PanelView) : null;
  } catch {
    return null;
  }
}

export function writePanel(view: PanelView | null): void {
  try {
    globalThis.localStorage?.setItem(PANEL_KEY, view ?? "");
  } catch {
    // The state stays in memory for this page.
  }
}
