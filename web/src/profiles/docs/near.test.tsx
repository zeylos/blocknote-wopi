// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { setDrawAll, useNear, useZone } from "./near";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no IntersectionObserver: a node counts as near unless a test installs a fake one.
class Never {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function Probe() {
  const [watchNear, near] = useNear();
  const [watchZone, zoneNear, keep] = useZone();
  return (
    <div ref={watchNear}>
      <span ref={watchZone} data-state={`${near}:${zoneNear}:${keep}`} />
    </div>
  );
}

afterEach(() => {
  setDrawAll(false);
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
});

describe("the draw of everything", () => {
  it("makes each node near while it is on, and lets the observer decide when it is off", () => {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = Never;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<Probe />));
    const state = () => host.querySelector("span")!.getAttribute("data-state");
    expect(state()).toBe("false:false:false");
    act(() => setDrawAll(true));
    expect(state()).toBe("true:true:true");
    act(() => setDrawAll(false));
    expect(state()).toBe("true:false:false");
    act(() => root.unmount());
    host.remove();
  });
});
