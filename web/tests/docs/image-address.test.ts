import { describe, expect, it } from "vitest";
import { bytesOf, documentText, profile, textOf } from "./support/profile";

describe("the address of an image block", () => {
  const urls = ["", `asset:${"a".repeat(32)}`, "https://other.example/a.png", "http://127.0.0.1/x", "data:image/png;base64,AAAA", "blob:http://localhost/x", "/api/file", "asset:NOT-HEX", "ASSET:" + "a".repeat(32)];

  it("opens each address as it is: a foreign document never loses a block, and the page decides what it shows", () => {
    for (const url of urls) {
      const result = profile.parse(bytesOf(documentText([{ type: "image", props: { url, name: "n" } }])));
      expect(result.ok, url).toBe(true);
      if (!result.ok) continue;
      expect(result.blocks).toHaveLength(1);
      expect((result.blocks[0]!.props as { url?: string }).url ?? "", url).toBe(url);
    }
  });

  it("writes the address back as it is, so that a save does not change a block that this page cannot show", () => {
    const blocks = urls.map((url) => ({ type: "image", props: { url, name: "n" } }));
    const result = profile.parse(bytesOf(documentText(blocks)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const again = JSON.parse(textOf(profile.serialise(result.blocks, {}))) as { blocks: { props?: { url?: string } }[] };
    expect(again.blocks.map((block) => block.props?.url ?? "")).toEqual(urls);
  });

  it("refuses an address above the length limit", () => {
    const result = profile.parse(bytesOf(documentText([{ type: "image", props: { url: "x".repeat(5000) } }])));
    expect(result.ok).toBe(false);
  });
});
