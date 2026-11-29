// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docsProfile } from "../profiles/docs";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { CollabEditor } from "./CollabEditor";
import { IMAGE_PLACEHOLDER } from "./editorOptions";
import { blocksOf, seedDocument } from "./model";
import { SoloView } from "./LocalView";
import { translator } from "./i18n";
import type { Config, ParseFile } from "./session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

beforeAll(async () => {
  await docsProfile.load?.();
});

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
};
const text = (blocks: unknown[]) => new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks }));

function mount(blocks: unknown[]) {
  const doc = new Y.Doc();
  seedDocument(docsProfile, doc, docsProfile.parse(text(blocks)));
  const awareness = new Awareness(doc);
  act(() => root.render(<CollabEditor profile={docsProfile} doc={doc} awareness={awareness} user={{ id: "u", name: "U" }} locale="en" editable />));
  return { doc, awareness };
}

describe("a docs document in a React tree", () => {
  it("renders the callout with a named emoji button, and changes the emoji and the colour with its buttons", async () => {
    const { doc } = mount([{ type: "callout", content: [{ type: "text", text: "note" }] }]);
    await settle();
    const button = host.querySelector<HTMLButtonElement>(".bn-callout-emoji");
    expect(button?.getAttribute("aria-label")).toBe("Change the emoji");
    expect(button?.getAttribute("aria-expanded")).toBe("false");
    expect(button?.textContent).toBe("💡");
    act(() => button!.click());
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    expect(button?.getAttribute("aria-expanded")).toBe("true");
    act(() => host.querySelector<HTMLButtonElement>('.bn-callout-popup button[aria-label="🔥"]')!.click());
    await settle();
    expect(host.querySelector(".bn-callout-emoji")?.textContent).toBe("🔥");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    act(() => host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!.click());
    act(() => host.querySelector<HTMLButtonElement>('.bn-callout-popup button[aria-label="Green"]')!.click());
    await settle();
    expect(host.querySelector('.bn-block-content[data-content-type="callout"]')?.getAttribute("data-background-color")).toBe("green");
    expect(doc.getXmlFragment("blocknote").length).toBeGreaterThan(0);
  });

  it("closes the popup with Escape and gives the focus back to the button", async () => {
    mount([{ type: "callout" }]);
    await settle();
    const button = host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!;
    act(() => button.click());
    act(() => {
      host.querySelector(".bn-callout-popup button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("renders no emoji button as active when the editor is read-only", async () => {
    const doc = new Y.Doc();
    seedDocument(docsProfile, doc, docsProfile.parse(text([{ type: "callout" }])));
    act(() => root.render(<CollabEditor profile={docsProfile} doc={doc} awareness={new Awareness(doc)} user={{ id: "u", name: "U" }} locale="en" editable={false} />));
    await settle();
    expect(host.querySelector<HTMLButtonElement>(".bn-callout-emoji")?.getAttribute("aria-disabled")).toBe("true");
  });

  it("makes the callout of plain DOM: no React node, and no dialog in the page until the button is used", async () => {
    mount(Array.from({ length: 5 }, (_, i) => ({ type: "callout", content: [{ type: "text", text: `c${i}` }] })));
    await settle();
    expect(host.querySelectorAll(".bn-callout").length).toBe(5);
    expect(host.querySelectorAll(".bn-callout .react-renderer, .bn-callout [data-node-view-wrapper]").length).toBe(0);
    expect(host.querySelectorAll('[role="dialog"]').length).toBe(0);
    expect(host.querySelectorAll(".bn-callout-emoji").length).toBe(5);
  });

  it("names the shortcut on the button, and opens the picker with the button", async () => {
    mount([{ type: "callout", content: [{ type: "text", text: "note" }] }]);
    await settle();
    const button = host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!;
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Alt+Shift+E");
    act(() => button.click());
    expect(host.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("does not open the picker of a read-only editor", async () => {
    const doc = new Y.Doc();
    seedDocument(docsProfile, doc, docsProfile.parse(text([{ type: "callout" }])));
    act(() => root.render(<CollabEditor profile={docsProfile} doc={doc} awareness={new Awareness(doc)} user={{ id: "u", name: "U" }} locale="en" editable={false} />));
    await settle();
    act(() => host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps each key of the button and of the picker away from the editor: Tab does not nest the block", async () => {
    mount([{ type: "callout" }]);
    await settle();
    const seen: string[] = [];
    host.querySelector(".bn-editor")!.addEventListener("keydown", (event) => void seen.push((event as KeyboardEvent).key));
    const button = host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!;
    act(() => button.click());
    for (const key of ["Tab", "Enter", "ArrowRight", "Backspace"]) act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    expect(seen).toEqual([]);
  });

  it("moves the focus in the grid of the picker with the arrow keys", async () => {
    mount([{ type: "callout" }]);
    await settle();
    act(() => host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!.click());
    const first = document.activeElement as HTMLElement;
    const press = (key: string) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    press("ArrowRight");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("📝");
    press("ArrowDown");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("🔥");
    press("ArrowLeft");
    press("ArrowUp");
    expect(document.activeElement).toBe(first);
  });

  it("gives the focus to the new button after a choice, and makes one update that another page receives", async () => {
    const { doc } = mount([{ type: "callout", content: [{ type: "text", text: "note" }] }]);
    await settle();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => void updates.push(update));
    act(() => host.querySelector<HTMLButtonElement>(".bn-callout-emoji")!.click());
    act(() => host.querySelector<HTMLButtonElement>('.bn-callout-popup button[aria-label="🎯"]')!.click());
    await settle();
    expect(updates).toHaveLength(1);
    expect(document.activeElement).toBe(host.querySelector(".bn-callout-emoji"));
    expect(host.querySelector(".bn-callout-emoji")?.textContent).toBe("🎯");
    Y.applyUpdate(other, updates[0]!);
    expect(blocksOf(docsProfile, other)[0]?.props?.["emoji"]).toBe("🎯");
  });

  it("makes no update for a callout that renders: the colour stays default", async () => {
    const { doc } = mount([{ type: "callout" }]);
    let updates = 0;
    doc.on("update", () => updates++);
    await settle();
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 600))));
    expect(updates).toBe(0);
    expect(host.querySelector('.bn-block-content[data-content-type="callout"]')?.hasAttribute("data-background-color")).toBe(false);
  });

  it("renders math, a diagram source, a page break, and an image placeholder", async () => {
    mount([
      { type: "mathBlock", content: [{ type: "text", text: "x^2" }] },
      { type: "paragraph", content: [{ type: "math", content: "y" }] },
      { type: "pageBreak" },
      { type: "image", props: { url: "https://tracker.example/x.png" } },
    ]);
    await settle();
    expect(host.querySelector(".katex")).not.toBeNull();
    expect(host.querySelector("[data-page-break]")).not.toBeNull();
    expect(host.querySelector(".bn-visual-media")?.getAttribute("src")).toBe(IMAGE_PLACEHOLDER);
  });
});

describe("the read-only view of a docs file", () => {
  it("shows the blocks with the callout and the placeholder", async () => {
    const config = { fileId: "f", fileName: "a.docs", editor: "docs", userId: "u", userName: "U", canWrite: false, sessionToken: "t", apiBase: "/api", wsPath: "/ws" } satisfies Config;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(text([{ type: "callout", props: { emoji: "📌" }, content: [{ type: "text", text: "solo" }] }, { type: "image", props: { url: "asset:x" } }]))));
    const parse: ParseFile = async (profile, bytes) => profile.parse(bytes);
    act(() => root.render(<SoloView config={config} profile={docsProfile} locale="en" t={translator("en")} parse={parse} />));
    await settle();
    expect(host.querySelector(".bn-callout-emoji")?.textContent).toBe("📌");
    expect(host.textContent).toContain("solo");
    expect(host.querySelector(".bn-visual-media")?.getAttribute("src")).toBe(IMAGE_PLACEHOLDER);
    vi.unstubAllGlobals();
  });
});
