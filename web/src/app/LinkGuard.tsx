import { useEffect, useRef, type ReactNode } from "react";
import { openLink } from "./links";

function onLinkEvent(event: MouseEvent): void {
  const anchor = event.target instanceof Element ? event.target.closest("a") : null;
  if (!anchor) return;
  event.preventDefault();
  event.stopPropagation();
  // A click, also one with Ctrl, Meta, or Shift, and a click that the keyboard makes with Enter. Only the middle button of `auxclick` opens.
  if (event.type === "click" || event.button === 1) openLink(anchor.getAttribute("href"));
}

/**
 * Takes each click on a link below it, so that only a permitted address opens a new tab.
 * The browser menu "open in new tab" of the context menu cannot be covered.
 */
export function LinkGuard({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    element.addEventListener("click", onLinkEvent, true);
    element.addEventListener("auxclick", onLinkEvent, true);
    return () => {
      element.removeEventListener("click", onLinkEvent, true);
      element.removeEventListener("auxclick", onLinkEvent, true);
    };
  }, []);
  return <div ref={root}>{children}</div>;
}
