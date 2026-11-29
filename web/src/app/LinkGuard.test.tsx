// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkGuard } from "./LinkGuard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PERMITTED = ["https://example.org/page", "http://example.org/", "mailto:a@example.org"];
const REFUSED = ["ftp://example.org/x", "tel:+123", "./other.md", "#heading", "javascript:alert(1)", "", "data:text/html,x"];

describe("LinkGuard", () => {
  let root: Root;
  let host: HTMLElement;
  let open: ReturnType<typeof vi.fn>;
  let outer: ReturnType<typeof vi.fn<(event: Event) => void>>;

  beforeEach(() => {
    open = vi.fn();
    vi.stubGlobal("open", open);
    host = document.createElement("div");
    document.body.appendChild(host);
    outer = vi.fn<(event: Event) => void>();
    for (const type of ["click", "auxclick"]) host.addEventListener(type, outer);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function link(href: string): HTMLElement {
    act(() =>
      root.render(
        <LinkGuard>
          <p>
            <a href={href} target="_blank">
              <b>text</b>
            </a>
            <span id="plain">plain</span>
          </p>
        </LinkGuard>,
      ),
    );
    return host.querySelector("b")!;
  }

  function fire(target: Element, type: "click" | "auxclick", init: MouseEventInit = {}): MouseEvent {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
    act(() => void target.dispatchEvent(event));
    return event;
  }

  const variants: [string, "click" | "auxclick", MouseEventInit][] = [
    ["a plain click", "click", {}],
    ["a click with Ctrl", "click", { ctrlKey: true }],
    ["a click with Meta", "click", { metaKey: true }],
    ["a click with Shift", "click", { shiftKey: true }],
    ["a click that the Enter key makes", "click", { detail: 0 }],
    ["a middle click", "auxclick", { button: 1 }],
  ];

  for (const [name, type, init] of variants) {
    it(`opens a permitted address with no opener and no referrer for ${name}`, () => {
      for (const href of PERMITTED) {
        open.mockClear();
        const event = fire(link(href), type, init);
        expect(open, href).toHaveBeenCalledExactlyOnceWith(href, "_blank", "noopener,noreferrer");
        expect(event.defaultPrevented).toBe(true);
        expect(outer).not.toHaveBeenCalled();
      }
    });

    it(`does nothing for another address and stops the browser for ${name}`, () => {
      for (const href of REFUSED) {
        const event = fire(link(href), type, init);
        expect(open, href).not.toHaveBeenCalled();
        expect(event.defaultPrevented, href).toBe(true);
        expect(outer).not.toHaveBeenCalled();
      }
    });
  }

  it("does not open for the right button of auxclick, and stops the browser", () => {
    const event = fire(link(PERMITTED[0]!), "auxclick", { button: 2 });
    expect(open).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves a click outside a link alone", () => {
    link(PERMITTED[0]!);
    const event = fire(host.querySelector("#plain")!, "click");
    expect(event.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(outer).toHaveBeenCalledOnce();
  });
});
