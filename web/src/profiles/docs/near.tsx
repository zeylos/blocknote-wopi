import { Component, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

// A node draws its heavy preview only when it is near the visible part of the page. The margins are in pixels above and below the visible part.
// A formula asks for its drawing at `NEAR_MARGIN`, and it gives the markup back beyond `KEEP_MARGIN`.
const NEAR_MARGIN = "800px 0px";
const KEEP_MARGIN = "2400px 0px";

/** The nearest ancestor that scrolls, or null for the page. A margin of the observer reaches beyond the clip of a scroll container only when that container is the root. */
function scrollRoot(element: Element): Element | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
  }
  return null;
}

// While this is on, each node counts as near, so a print finds each formula and each diagram drawn. The breaker and the guards stay in force.
let drawEverything = false;
const drawAllListeners = new Set<() => void>();
const subscribeDrawAll = (listener: () => void): (() => void) => {
  drawAllListeners.add(listener);
  return () => void drawAllListeners.delete(listener);
};
const drawAllNow = (): boolean => drawEverything;

/** True while a print draws everything. */
export const isDrawingAll = drawAllNow;

/** Turns the draw of every formula and every diagram on or off, whatever their place on the page. */
export function setDrawAll(on: boolean): void {
  if (drawEverything === on) return;
  drawEverything = on;
  for (const listener of [...drawAllListeners]) listener();
}

interface Watch {
  observer: IntersectionObserver;
  callbacks: Map<Element, (visible: boolean) => void>;
}

// One observer for each scroll root and each margin.
const watches = new Map<Element | null, Map<string, Watch>>();

function watchFor(root: Element | null, margin: string): Watch {
  let byMargin = watches.get(root);
  if (!byMargin) watches.set(root, (byMargin = new Map()));
  let found = byMargin.get(margin);
  if (!found) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    const observer = new IntersectionObserver(
      (entries) => {
        // A node can enter and leave between two calls: the last entry of each target counts.
        const last = new Map<Element, boolean>();
        for (const entry of entries) last.set(entry.target, entry.isIntersecting);
        for (const [target, visible] of last) callbacks.get(target)?.(visible);
      },
      { root, rootMargin: margin },
    );
    byMargin.set(margin, (found = { observer, callbacks }));
  }
  return found;
}

function observe(element: Element, margin: string, callback: (visible: boolean) => void): () => void {
  const { observer, callbacks } = watchFor(scrollRoot(element), margin);
  callbacks.set(element, callback);
  observer.observe(element);
  return () => {
    callbacks.delete(element);
    observer.unobserve(element);
  };
}

/** For a test that replaces `IntersectionObserver`. */
export function resetNearObserver(): void {
  for (const byMargin of watches.values()) for (const { observer } of byMargin.values()) observer.disconnect();
  watches.clear();
}

/**
 * A ref for the element to watch, and a flag that becomes true once the element was near the visible part. The flag stays true.
 * A browser with no `IntersectionObserver` gets true at once.
 */
export function useNear(): [(element: HTMLElement | null) => void, boolean] {
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const all = useSyncExternalStore(subscribeDrawAll, drawAllNow, drawAllNow);
  // A node that a print made near stays near, as a node that the user scrolled to.
  useEffect(() => {
    if (all) setNear(true);
  }, [all]);
  const stop = useRef<(() => void) | undefined>(undefined);
  const watch = useCallback((element: HTMLElement | null) => {
    stop.current?.();
    stop.current = undefined;
    if (element && typeof IntersectionObserver !== "undefined") {
      stop.current = observe(element, NEAR_MARGIN, (visible) => {
        if (!visible) return;
        stop.current?.();
        stop.current = undefined;
        setNear(true);
      });
    }
  }, []);
  return [watch, near || all];
}

/**
 * Like `useNear`, with two zones that follow the scroll in both directions. `near` is true while the element is near the
 * visible part. `keep` is true while it is within a larger margin. A browser with no `IntersectionObserver` gets true for both.
 */
export function useZone(): [(element: HTMLElement | null) => void, boolean, boolean] {
  const plain = typeof IntersectionObserver === "undefined";
  const [near, setNear] = useState(plain);
  const [keep, setKeep] = useState(plain);
  const all = useSyncExternalStore(subscribeDrawAll, drawAllNow, drawAllNow);
  const stop = useRef<(() => void) | undefined>(undefined);
  const watch = useCallback((element: HTMLElement | null) => {
    stop.current?.();
    stop.current = undefined;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const stopNear = observe(element, NEAR_MARGIN, setNear);
    const stopKeep = observe(element, KEEP_MARGIN, setKeep);
    stop.current = () => {
      stopNear();
      stopKeep();
    };
  }, []);
  return [watch, near || all, keep || all];
}

interface BoundaryProps {
  /** The boundary shows the fallback again after each change of this key, so an edit of the source can repair the node. */
  resetKey: string;
  fallback: ReactNode;
  children: ReactNode;
}

/** Keeps a throw of one node (a render of KaTeX or Mermaid) out of the editor root. */
export class NodeBoundary extends Component<BoundaryProps, { failed: boolean; key: string }> {
  override state = { failed: false, key: this.props.resetKey };

  static getDerivedStateFromProps(props: BoundaryProps, state: { failed: boolean; key: string }): { failed: boolean; key: string } | null {
    return props.resetKey !== state.key ? { failed: false, key: props.resetKey } : null;
  }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.warn("A node of the page could not be drawn:", error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
