import { useEffect, useState, type RefObject } from "react";

/** True when the large title is out of view, so the bar shows the name. Without IntersectionObserver the bar shows it always. */
export function useTitleOutOfView(target: RefObject<Element | null>): boolean {
  const supported = typeof IntersectionObserver !== "undefined";
  const [out, setOut] = useState(false);
  useEffect(() => {
    const element = target.current;
    if (!supported || !element) return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setOut(!last.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [supported, target]);
  return supported ? out : true;
}
