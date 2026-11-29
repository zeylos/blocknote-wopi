// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Awareness } from "y-protocols/awareness";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docsProfile } from "../profiles/docs";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { AssetClient } from "./assets";
import { CollabEditor } from "./CollabEditor";
import { seedDocument } from "./model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
installDomPolyfills();
window.matchMedia ??= (() => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })) as never;

let root: Root;
let host: HTMLElement;
beforeAll(async () => {
  await docsProfile.load?.();
}, 120_000);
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

const pdf = (n: number) => new File([`%PDF-1.7 ${n}`], `${n}.pdf`, { type: "application/pdf" });
const fileBlock = (i: number) => ({ type: "file", props: { url: `asset:${i.toString(16).padStart(32, "a")}`, name: `f${i}` } });

// Real: CollabEditor, its drop handler, the count check. Fake: the server.
function mount(existing: number) {
  const posts: number[] = [];
  const fetchMock = (async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") !== "POST") return new Response(null, { status: 404 });
    posts.push(posts.length);
    const id = posts.length.toString(16).padStart(32, "0");
    return new Response(JSON.stringify({ id, ext: "bin", type: "application/octet-stream", size: 3, used: 3, budget: 1 << 30 }), { status: 201 });
  }) as unknown as typeof fetch;
  const assets = new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock, sleep: async () => undefined });
  const doc = new Y.Doc();
  seedDocument(docsProfile, doc, { ok: true, blocks: [{ type: "paragraph", content: [] }, ...Array.from({ length: existing }, (_, i) => fileBlock(i))] as never, meta: {} });
  const notices: string[] = [];
  const shown: { editor?: { document: { type: string }[] } } = {};
  act(() =>
    root.render(
      <CollabEditor profile={docsProfile} doc={doc} awareness={new Awareness(doc)} user={{ id: "u", name: "U" }} locale="en" editable assets={assets} onPasteNotice={(notice) => notices.push(notice)} onEditor={(editor) => (shown.editor = (editor ?? undefined) as never)} />,
    ),
  );
  return { count: () => shown.editor!.document.filter((block) => block.type === "file").length, posts, notices };
}

function drop(files: File[]): Event {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
  const target = host.querySelector(".bn-editor") ?? host.querySelector(".drop-scope")!;
  act(() => void target.dispatchEvent(event));
  return event;
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
};

describe("a drop of files on the editor of the docs profile", () => {
  it("is refused with the notice, and sends nothing, when it would pass 200 media blocks", async () => {
    const { count, posts, notices } = mount(199);
    await settle();
    const event = drop([1, 2, 3].map(pdf));
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(notices).toEqual(["refused"]);
    expect(posts).toEqual([]);
    expect(count()).toBe(199);
  });

  it("takes a drop that reaches exactly 200 media blocks", async () => {
    const { count, posts, notices } = mount(199);
    await settle();
    drop([pdf(1)]);
    await settle();
    expect(notices).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(count()).toBe(200);
  });
});
