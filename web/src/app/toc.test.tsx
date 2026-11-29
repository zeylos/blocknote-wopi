// @vitest-environment jsdom
import type { BlockNoteEditor } from "@blocknote/core";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translator } from "./i18n";
import { SidePanel } from "./SidePanel";
import { TableOfContents } from "./TableOfContents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = translator("en");
const text = (value: string) => [{ type: "text", text: value, styles: {} }];
const heading = (id: string, level: number, value: string) => ({ id, type: "heading", props: { level }, content: text(value), children: [] });

function fakeEditor(initial: unknown[]) {
  const listeners = new Set<() => void>();
  const editor = {
    document: initial,
    domElement: undefined,
    onChange: (callback: () => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
  return { editor: editor as unknown as BlockNoteEditor, set: (blocks: unknown[]) => { editor.document = blocks; listeners.forEach((l) => l()); }, listeners };
}

describe("the side panel and the table of contents", () => {
  let root: Root;
  let host: HTMLElement;
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const all = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

  it("shows the title and the content, and calls onClose from the close button", () => {
    const onClose = vi.fn();
    act(() => root.render(<SidePanel title="Contents" closeLabel="Close the panel" onClose={onClose}><p data-testid="inside">x</p></SidePanel>));
    expect(q("side-panel")!.getAttribute("aria-label")).toBe("Contents");
    expect(q("side-panel")!.textContent).toContain("Contents");
    expect(q("inside")).not.toBeNull();
    act(() => q("side-panel-close")!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q("side-panel-close")!.getAttribute("aria-label")).toBe("Close the panel");
  });

  it("lists the headings with level and block id, and the full text as title", () => {
    const { editor } = fakeEditor([heading("a", 1, "Alpha"), heading("b", 3, "Beta"), heading("c", 4, "Deep")]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    const entries = all("toc-entry");
    expect(entries.map((e) => [e.dataset["level"], e.dataset["blockId"], e.getAttribute("title")])).toEqual([["1", "a", "Alpha"], ["3", "b", "Beta"]]);
    expect(q("toc")!.getAttribute("aria-label")).toBe("Headings of the document");
    expect(entries[0]!.getAttribute("aria-current")).toBe("location");
    expect(entries[1]!.getAttribute("aria-current")).toBeNull();
  });

  it("shows the empty text, and updates after a change of the editor", () => {
    const { editor, set } = fakeEditor([]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    expect(q("toc-empty")!.textContent).toBe("This document has no headings.");
    expect(q("toc")).toBeNull();
    set([heading("a", 2, "New")]);
    act(() => vi.advanceTimersByTime(300));
    expect(q("toc-empty")).toBeNull();
    expect(all("toc-entry")).toHaveLength(1);
    set([]);
    act(() => vi.advanceTimersByTime(300));
    expect(q("toc-empty")).not.toBeNull();
  });

  it("stops listening when it unmounts", () => {
    const { editor, listeners } = fakeEditor([heading("a", 1, "A")]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    expect(listeners.size).toBe(1);
    act(() => root.render(<p />));
    expect(listeners.size).toBe(0);
  });

  const key = (target: EventTarget, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    act(() => void target.dispatchEvent(event));
    return event;
  };

  describe("an overlay panel", () => {
    let toggle: HTMLButtonElement;
    let onClose: ReturnType<typeof vi.fn<() => void>>;
    const render = (overlay: boolean) =>
      act(() =>
        root.render(
          <SidePanel title="Contents" closeLabel="Close" onClose={onClose} overlay={overlay}>
            <button type="button" data-testid="inner">in</button>
          </SidePanel>,
        ),
      );
    beforeEach(() => {
      onClose = vi.fn();
      toggle = document.createElement("button");
      toggle.setAttribute("data-panel-toggle", "");
      document.body.appendChild(toggle);
    });
    afterEach(() => toggle.remove());

    it("closes on an outside press, but not on a press inside, on the toggle, or in a dialog", () => {
      render(true);
      const press = (target: Element) => act(() => void target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
      press(q("inner")!);
      press(toggle);
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      document.body.appendChild(dialog);
      press(dialog);
      dialog.remove();
      expect(onClose).not.toHaveBeenCalled();
      press(document.body);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes on Escape from the panel, the toggle, and the body only", () => {
      render(true);
      key(q("inner")!);
      key(toggle);
      key(document.body);
      expect(onClose).toHaveBeenCalledTimes(3);
    });

    it("keeps the panel on an Escape that another part handled or that comes from elsewhere", () => {
      render(true);
      key(q("inner")!, { cancelable: true });
      onClose.mockClear();
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      const item = document.createElement("button");
      menu.appendChild(item);
      document.body.appendChild(menu);
      key(item);
      const editor = document.createElement("div");
      editor.contentEditable = "true";
      document.body.appendChild(editor);
      key(editor);
      expect(onClose).not.toHaveBeenCalled();
      const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      handled.preventDefault();
      act(() => void q("inner")!.dispatchEvent(handled));
      expect(onClose).not.toHaveBeenCalled();
      menu.remove();
      editor.remove();
    });

    it("ignores Escape and an outside press when it does not lie over the document", () => {
      render(false);
      key(q("inner")!);
      act(() => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
      expect(onClose).not.toHaveBeenCalled();
    });

    it("moves the focus to the toggle when the panel closes with the focus inside, and not otherwise", () => {
      render(true);
      q("inner")!.focus();
      expect(document.activeElement).toBe(q("inner"));
      act(() => root.render(<p />));
      expect(document.activeElement).toBe(toggle);
      toggle.blur();
      render(true);
      const outside = document.createElement("input");
      document.body.appendChild(outside);
      outside.focus();
      act(() => root.render(<p />));
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });

    it("calls onClose from the close button, with the same focus return", () => {
      const Host = () => {
        const [open, setOpen] = useState(true);
        return open ? <SidePanel title="C" closeLabel="Close" onClose={() => setOpen(false)}><span /></SidePanel> : null;
      };
      act(() => root.render(<Host />));
      q("side-panel-close")!.focus();
      act(() => q("side-panel-close")!.click());
      expect(q("side-panel")).toBeNull();
      expect(document.activeElement).toBe(toggle);
    });
  });

  it("calls onNavigate after a click on an entry", () => {
    const { editor } = fakeEditor([heading("a", 1, "Alpha")]);
    const onNavigate = vi.fn();
    act(() => root.render(<TableOfContents editor={editor} t={t} onNavigate={onNavigate} />));
    act(() => q("toc-entry")!.click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("refreshes after at most one second when the document changes without a pause", () => {
    const { editor, set } = fakeEditor([heading("a", 1, "Alpha")]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    const next = [heading("a", 1, "Alpha"), heading("b", 1, "Beta")];
    for (let elapsed = 0; elapsed < 900; elapsed += 100) {
      set(next);
      act(() => vi.advanceTimersByTime(100));
    }
    expect(all("toc-entry")).toHaveLength(1);
    set(next);
    act(() => vi.advanceTimersByTime(100));
    expect(all("toc-entry")).toHaveLength(2);
    act(() => vi.advanceTimersByTime(2000));
    expect(all("toc-entry")).toHaveLength(2);
  });

  it("cuts a long text to 200 characters, keeps the title, and shows no cut notice for a short list", () => {
    const long = "w".repeat(100_000);
    const { editor } = fakeEditor([heading("a", 1, long)]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    expect(all("toc-entry")[0]!.textContent).toHaveLength(201);
    expect(all("toc-entry")[0]!.getAttribute("title")!.length).toBe(501);
    expect(q("toc-cut")).toBeNull();
  });

  it("lists the first 2000 headings and says that the list is cut", () => {
    const { editor } = fakeEditor(Array.from({ length: 2500 }, (_, i) => heading(`h${i}`, 1, `Heading ${i}`)));
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    expect(all("toc-entry")).toHaveLength(2000);
    expect(q("toc-cut")!.textContent).toBe("The list shows the first 2000 headings.");
    act(() => root.render(<TableOfContents editor={editor} t={translator("fr")} />));
    expect(q("toc-cut")!.textContent).toBe("La liste montre les 2000 premiers titres.");
  });
});

describe("the active entry in a page", () => {
  let host: HTMLElement;
  let root: Root;
  let scroller: HTMLElement;
  let editorRoot: HTMLElement;
  let scrollTop = 0;
  let contentHeight = 5000;
  const tops = new Map<string, number>();
  const hidden = new Set<string>();
  const scrolled = new Set<string>();
  const entries = () => [...host.querySelectorAll<HTMLElement>('[data-testid="toc-entry"]')];
  const current = () => entries().filter((e) => e.getAttribute("aria-current") === "location").map((e) => e.dataset["blockId"]);

  beforeEach(() => {
    vi.useFakeTimers();
    scrollTop = 0;
    contentHeight = 5000;
    tops.clear();
    hidden.clear();
    scrolled.clear();
    scroller = document.createElement("main");
    scroller.className = "shell-body";
    Object.defineProperty(scroller, "scrollTop", { get: () => scrollTop, set: (v: number) => void (scrollTop = v), configurable: true });
    Object.defineProperty(scroller, "clientHeight", { get: () => 800, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { get: () => contentHeight, configurable: true });
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    editorRoot = document.createElement("div");
    scroller.appendChild(editorRoot);
    host = document.createElement("div");
    document.body.append(scroller, host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    scroller.remove();
    host.remove();
    vi.useRealTimers();
  });

  function pageEditor(ids: string[]) {
    const { editor } = fakeEditor(ids.map((id) => heading(id, 1, id)));
    for (const id of ids) {
      const outer = document.createElement("div");
      outer.className = "bn-block-outer";
      outer.dataset["id"] = id;
      const content = document.createElement("div");
      content.className = "bn-block-content";
      content.dataset["contentType"] = "heading";
      content.getBoundingClientRect = () => ({ top: (tops.get(id) ?? 0) - scrollTop }) as DOMRect;
      content.getClientRects = () => (hidden.has(id) ? ([] as unknown as DOMRectList) : ([{}] as unknown as DOMRectList));
      content.scrollIntoView = () => void scrolled.add(id);
      outer.appendChild(content);
      editorRoot.appendChild(outer);
    }
    (editor as unknown as { domElement: HTMLElement }).domElement = editorRoot;
    return editor;
  }
  const frames = () => act(() => void vi.advanceTimersByTime(50));
  const scrollTo = (value: number) => {
    scrollTop = value;
    act(() => void scroller.dispatchEvent(new Event("scroll")));
    frames();
  };

  it("follows the scroll with a lookup of the positions, also in a long jump", () => {
    contentHeight = 600 * 300 + 800;
    const ids = Array.from({ length: 300 }, (_, i) => `h${i}`);
    ids.forEach((id, i) => tops.set(id, i * 600));
    const editor = pageEditor(ids);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    frames();
    expect(current()).toEqual(["h0"]);
    scrollTo(600 * 150);
    expect(current()).toEqual(["h150"]);
    scrollTo(contentHeight - 800);
    expect(current()).toEqual(["h299"]);
    scrollTo(0);
    expect(current()).toEqual(["h0"]);
  });

  it("marks the last heading in the view at the end of the scroller", () => {
    tops.set("a", 0);
    tops.set("b", 4000);
    tops.set("c", 4400);
    tops.set("d", 4700);
    const editor = pageEditor(["a", "b", "c", "d"]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    scrollTo(4200);
    expect(current()).toEqual(["d"]);
  });

  it("skips a heading with no layout box, and scrolls to the nearest ancestor with a box when its entry is clicked", () => {
    tops.set("a", 0);
    tops.set("b", 100);
    tops.set("c", 200);
    hidden.add("b");
    const editor = pageEditor(["a", "b", "c"]);
    const outer = editorRoot.children[1] as HTMLElement;
    outer.getClientRects = () => ([{}] as unknown as DOMRectList);
    outer.scrollIntoView = () => void scrolled.add("outer-b");
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    scrollTo(1000);
    expect(current()).toEqual(["c"]);
    act(() => entries()[1]!.click());
    expect(scrolled.has("b")).toBe(false);
    expect(scrolled.has("outer-b")).toBe(true);
    expect(current()).toEqual(["c"]);
  });

  it("keeps the entry that the user chose until the user scrolls again", () => {
    tops.set("a", 0);
    tops.set("b", 4000);
    tops.set("c", 4400);
    const editor = pageEditor(["a", "b", "c"]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    scrollTo(4200);
    expect(current()).toEqual(["c"]);
    act(() => entries()[1]!.click());
    frames();
    expect(current()).toEqual(["b"]);
    act(() => void vi.advanceTimersByTime(300));
    scrollTo(0);
    expect(current()).toEqual(["a"]);
  });

  it("measures again when an element is re-created with the same list", () => {
    tops.set("a", 0);
    tops.set("b", 3000);
    const editor = pageEditor(["a", "b"]);
    act(() => root.render(<TableOfContents editor={editor} t={t} />));
    scrollTo(2990);
    expect(current()).toEqual(["b"]);
    const old = editorRoot.children[1]!;
    const fresh = old.cloneNode(true) as HTMLElement;
    const content = fresh.firstElementChild as HTMLElement;
    content.getBoundingClientRect = () => ({ top: 3500 - scrollTop }) as DOMRect;
    content.getClientRects = () => ([{}] as unknown as DOMRectList);
    old.replaceWith(fresh);
    scrollTo(2995);
    expect(current()).toEqual(["a"]);
    scrollTo(3510);
    expect(current()).toEqual(["b"]);
  });
});
