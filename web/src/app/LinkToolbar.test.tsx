// @vitest-environment jsdom
import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { GuardedLinkToolbar } from "./LinkToolbar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

function Harness({ url }: { url: string }) {
  const editor = useCreateBlockNote();
  return (
    <BlockNoteView editor={editor} linkToolbar={false} formattingToolbar={false} slashMenu={false} sideMenu={false}>
      <GuardedLinkToolbar url={url} text="t" range={{ from: 1, to: 2 }} />
    </BlockNoteView>
  );
}

describe("GuardedLinkToolbar", () => {
  let root: Root;
  let host: HTMLElement;
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    open = vi.fn();
    vi.stubGlobal("open", open);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function buttons(url: string): HTMLButtonElement[] {
    act(() => root.render(<Harness url={url} />));
    return [...host.querySelectorAll<HTMLButtonElement>(".bn-link-toolbar button")];
  }

  it("has the edit, open, and delete buttons in this order", () => {
    expect(buttons("https://example.org/").map((button) => button.getAttribute("aria-label"))).toEqual([null, "Open in new tab", "Remove link"]);
  });

  it("opens a permitted address in a new tab with no opener and no referrer", () => {
    for (const url of ["https://example.org/a", "http://example.org/", "mailto:a@example.org"]) {
      open.mockClear();
      const button = buttons(url)[1]!;
      expect(button.disabled, url).toBe(false);
      act(() => button.click());
      expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
    }
  });

  it("disables the open button for another address and never calls window.open", () => {
    for (const url of ["ftp://example.org/x", "tel:+123", "./other.md", "#heading", "javascript:alert(1)", "other.md", "data:text/html,x"]) {
      const button = buttons(url)[1]!;
      expect(button.disabled, url).toBe(true);
      act(() => button.click());
      expect(open, url).not.toHaveBeenCalled();
    }
  });
});
