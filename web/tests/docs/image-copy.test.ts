// @vitest-environment jsdom
import { Awareness } from "y-protocols/awareness";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";

installDomPolyfills();

const ID = "0123456789abcdef0123456789abcdef";
const SVG = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";

describe("the HTML of a copy of an image block", () => {
  const editor = createCollabEditor(profile, new Y.Doc(), new Awareness(new Y.Doc()), { id: "u", name: "U" }, "en");
  const html = (props: Record<string, unknown>) => editor.blocksToHTMLLossy([{ type: "image", props }] as never);
  const written: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    written.length = 0;
  });

  it("writes an asset address, the name, the width, and the caption, and the paste path reads them back", () => {
    const text = html({ url: `asset:${ID}`, name: "a.png", caption: "Cap", previewWidth: 120 });
    expect(text).toContain(`src="asset:${ID}"`);
    expect(text).toContain("<figcaption>Cap</figcaption>");
    const back = editor.tryParseHTMLToBlocks(text) as unknown as { type: string; props: Record<string, unknown> }[];
    expect(back.map((block) => block.type)).toEqual(["image"]);
    expect(back[0]!.props).toMatchObject({ url: `asset:${ID}`, name: "a.png", caption: "Cap", previewWidth: 120 });
  });

  it("writes the colour and the alignment when they are not the default, and reads them back, with and without a caption", () => {
    for (const caption of ["Cap", ""]) {
      const text = html({ url: `asset:${ID}`, name: "a.png", caption, backgroundColor: "red", textAlignment: "center" });
      expect(text).toContain('data-background-color="red"');
      expect(text).toContain('data-text-alignment="center"');
      expect(text).not.toMatch(/data-url|data:|https?:/);
      const back = editor.tryParseHTMLToBlocks(text) as unknown as { props: Record<string, unknown> }[];
      expect(back[0]!.props).toMatchObject({ url: `asset:${ID}`, backgroundColor: "red", textAlignment: "center" });
    }
    const plain = html({ url: `asset:${ID}`, name: "a.png" });
    expect(plain).not.toMatch(/data-background-color|data-text-alignment/);
  });

  it("writes no src for any address that is not an asset address", () => {
    for (const url of [SVG, "data:image/png;base64,AAAA", "https://other.example/a.png", "blob:http://localhost/x", "ASSET:" + ID, `asset:${ID}x`]) {
      const text = html({ url, name: "n", caption: "Cap" });
      expect(text, url).not.toMatch(/src=|href=|data:|https?:|blob:/);
      expect(text, url).toContain("Cap");
    }
  });

  it("gives an `<img>` of the live document no address of a block, and no `<a>` either, when the preview is off", () => {
    const proto = HTMLImageElement.prototype;
    const set = proto.setAttribute;
    vi.spyOn(proto, "setAttribute").mockImplementation(function (this: Element, name: string, value: string) {
      if (name === "src") written.push(value);
      return set.call(this, name, value);
    });
    const descriptor = Object.getOwnPropertyDescriptor(proto, "src")!;
    Object.defineProperty(proto, "src", {
      configurable: true,
      get: descriptor.get,
      set(this: HTMLImageElement, value: string) {
        written.push(value);
        descriptor.set!.call(this, value);
      },
    });
    try {
      html({ url: SVG, name: "n" });
      html({ url: SVG, name: "n", showPreview: false, caption: "Cap" });
      editor.blocksToMarkdownLossy([{ type: "image", props: { url: SVG, name: "n" } }] as never);
      expect(written).toEqual([]);
      expect(html({ url: SVG, name: "n", showPreview: false })).not.toContain("href=");
    } finally {
      Object.defineProperty(proto, "src", descriptor);
    }
  });
});
