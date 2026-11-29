// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { AssetClient } from "../../src/app/assets";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { seedDocument } from "../../src/app/model";
import { installDomPolyfills } from "../markdown/support/dom";
import { bytesOf, documentText, profile } from "./support/profile";

installDomPolyfills();

const ID = "0123456789abcdef0123456789abcdef";
// The undo manager of the collaboration joins changes that come within 500 ms.
const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

type Block = { id: string; type: string; props: { url?: string; name?: string } };

describe("the undo of a media block", () => {
  const mounted: HTMLElement[] = [];
  afterEach(() => {
    for (const el of mounted.splice(0)) el.remove();
  });

  async function start() {
    const doc = new Y.Doc();
    const result = profile.parse(bytesOf(documentText([{ type: "paragraph", content: [{ type: "text", text: "a" }] }], { schema: 1 })));
    if (!result.ok) throw new Error(result.error.message);
    seedDocument(profile, doc, result);
    const assets = new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: (async () => new Response("", { status: 404 })) as never });
    const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", undefined, undefined, { assets });
    const el = document.createElement("div");
    document.body.appendChild(el);
    mounted.push(el);
    editor.mount(el);
    editor.isEditable = true;
    await settle();
    const blocks = () => editor.document as unknown as Block[];
    return { editor, el, blocks, first: () => blocks()[0]! };
  }

  it("takes a video block away, and the redo brings it back with its address and the Play button", async () => {
    const { editor, el, blocks, first } = await start();
    editor.insertBlocks([{ type: "video", props: { name: "a.mp4", url: `asset:${ID}` } } as never], first() as never, "after");
    await settle();
    expect(blocks().some((b) => b.type === "video")).toBe(true);
    editor.undo();
    expect(blocks().some((b) => b.type === "video")).toBe(false);
    editor.redo();
    const back = blocks().find((b) => b.type === "video")!;
    expect(back.props.url).toBe(`asset:${ID}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(el.querySelector(".bn-media-block[data-kind=video] .bn-media-button")?.textContent).toBe("Play");
  });

  it("sets the address of an upload back to empty, and shows the add button again", async () => {
    const { editor, el, blocks, first } = await start();
    const placeholder = editor.insertBlocks([{ type: "file", props: { name: "doc.pdf" } } as never], first() as never, "after")[0]!;
    await settle();
    editor.updateBlock(placeholder.id, { props: { url: `asset:${ID}`, name: "doc.pdf" } } as never);
    await settle();
    expect(blocks().find((b) => b.type === "file")!.props.url).toBe(`asset:${ID}`);
    editor.undo();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(blocks().find((b) => b.type === "file")!.props.url ?? "").toBe("");
    expect(el.querySelector(".bn-add-file-button")).not.toBeNull();
  });
});
