import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { CloseIcon } from "./icons";

interface SidePanelProps {
  title: string;
  closeLabel: string;
  onClose: () => void;
  /** True when the panel covers the document: an outside press or Escape closes it. */
  overlay?: boolean;
  children: ReactNode;
}

const TOGGLE = "[data-panel-toggle]";

export function SidePanel({ title, closeLabel, onClose, overlay = false, children }: SidePanelProps) {
  const root = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // At each close the focus moves to the toggle, so that it does not go to the body.
  useLayoutEffect(() => {
    const element = root.current;
    return () => {
      if (element?.contains(document.activeElement)) document.querySelector<HTMLElement>(TOGGLE)?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (!overlay) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest || target.closest(`.side-panel, ${TOGGLE}, [role="dialog"]`)) return;
      close.current();
    };
    // Escape belongs to a menu or a dialog that is open. It reaches this handler from the panel, the toggle, or the page body only.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Element | null;
      const own = target === document.body || target === document.documentElement || target?.closest?.(`.side-panel, ${TOGGLE}`);
      if (own) close.current();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [overlay]);

  return (
    <aside ref={root} className="side-panel" data-testid="side-panel" aria-label={title}>
      <div className="side-panel-head">
        <h2 className="side-panel-title">{title}</h2>
        <button type="button" className="bar-button" title={closeLabel} aria-label={closeLabel} data-testid="side-panel-close" onClick={() => close.current()}>
          <CloseIcon />
        </button>
      </div>
      <div className="side-panel-body">{children}</div>
    </aside>
  );
}
