// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import { beforeAll, describe, expect, it } from "vitest";
import { parseCalloutElement } from "../../src/profiles/docs/callout";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";

installDomPolyfills();

let editor: BlockNoteEditor;
beforeAll(() => {
  editor = BlockNoteEditor.create({ schema: profile.schema }) as unknown as BlockNoteEditor;
});

interface Found {
  type: string;
  props: Record<string, unknown>;
  text: string;
  styled: string[];
}

function parseHtml(html: string): Found[] {
  const blocks = editor.tryParseHTMLToBlocks(html) as unknown as { type: string; props: Record<string, unknown>; content?: { text?: string; styles?: object }[] }[];
  return blocks.map((block) => ({
    type: block.type,
    props: block.props,
    text: (block.content ?? []).map((item) => item.text ?? "").join(""),
    styled: (block.content ?? []).filter((item) => Object.keys(item.styles ?? {}).length > 0).map((item) => item.text ?? ""),
  }));
}

describe("the parse rules of the callout", () => {
  it("reads the internal clipboard form, with its props", () => {
    const html = `<div class="bn-block-group" data-node-type="blockGroup"><div class="bn-block-outer" data-node-type="blockOuter"><div class="bn-block" data-node-type="blockContainer"><div class="bn-block-content" data-content-type="callout" data-emoji="🔥" data-background-color="red" data-text-alignment="center"><p class="bn-inline-content">internal</p></div></div></div></div>`;
    expect(parseHtml(html)).toEqual([{ type: "callout", props: { emoji: "🔥", backgroundColor: "red", textAlignment: "center" }, text: "internal", styled: [] }]);
  });

  it("reads the server form of Docs and removes the repeated emoji", () => {
    const html = `<aside role="note" data-emoji="⚠️" data-background-color="orange"><p><span aria-hidden="true" data-emoji="⚠️">⚠️ </span>careful <strong>now</strong></p></aside>`;
    const [block] = parseHtml(html);
    expect(block).toMatchObject({ type: "callout", props: { emoji: "⚠️", backgroundColor: "orange" }, text: "careful now", styled: ["now"] });
  });

  it("reads the flat form of the client of Docs and removes its emoji button", () => {
    const html = `<div data-emoji="📌" data-background-color="blue" data-text-alignment="right"><button type="button">📌</button><p class="inline-content">pinned</p></div>`;
    expect(parseHtml(html)).toEqual([{ type: "callout", props: { emoji: "📌", backgroundColor: "blue", textAlignment: "right" }, text: "pinned", styled: [] }]);
  });

  it("does not take an aside with no role, a div with an emoji and no colour, or a plain div", () => {
    for (const html of [`<aside data-emoji="💡"><p>a</p></aside>`, `<div data-emoji="💡"><p>a</p></div>`, `<div><p>a</p></div>`, `<aside role="note"><p>a</p></aside>`]) {
      expect(parseHtml(html).every((block) => block.type !== "callout"), html).toBe(true);
    }
  });

  it("gives the defaults for a value that it does not know, in the function of the rule", () => {
    const element = (emoji: string, colour: string, align: string) => {
      const el = document.createElement("aside");
      el.setAttribute("role", "note");
      el.setAttribute("data-emoji", emoji);
      el.setAttribute("data-background-color", colour);
      el.setAttribute("data-text-alignment", align);
      return el;
    };
    expect(parseCalloutElement(element("e".repeat(33), "magenta", "middle"))).toEqual({ emoji: "💡", backgroundColor: "default", textAlignment: "left" });
    expect(parseCalloutElement(element("\u0001a", "#fff", "left"))).toMatchObject({ emoji: "💡", backgroundColor: "default" });
    expect(parseCalloutElement(element("🔥", "red", "right"))).toEqual({ emoji: "🔥", backgroundColor: "red", textAlignment: "right" });
    expect(parseCalloutElement(document.createElement("aside"))).toBeUndefined();
  });

  // Known limit: BlockNote reads each `data-*` attribute of the element itself, after the rule, so the value of the HTML wins.
  // The rich paste repairs the props of pasted and dropped HTML with the shape of `shape.ts`.
  it("keeps the raw attribute values that BlockNote reads (the rich paste must repair them)", () => {
    const [block] = parseHtml(`<aside role="note" data-emoji="${"e".repeat(33)}" data-background-color="magenta"><p>x</p></aside>`);
    expect(block!.props).toMatchObject({ emoji: "e".repeat(33), backgroundColor: "magenta" });
  });

  it("keeps a hostile emoji value as text and makes no element from it", () => {
    const [block] = parseHtml(`<aside role="note" data-emoji="&lt;img src=x onerror=alert(1)&gt;" data-background-color="red"><p>x</p></aside>`);
    expect(block!.props["emoji"]).toBe("<img src=x onerror=alert(1)>");
    expect(String(block!.props["emoji"]).length).toBeLessThanOrEqual(32);
  });
});

describe("the external HTML of the callout", () => {
  it("has the server form of Docs", async () => {
    const html = await editor.blocksToHTMLLossy([{ type: "callout", props: { emoji: "🚀", backgroundColor: "green" }, content: "launch" }] as never);
    expect(html).toContain('<aside role="note"');
    expect(html).toContain('data-emoji="🚀"');
    expect(html).toContain('data-background-color="green"');
    expect(html).toContain('<span aria-hidden="true" data-emoji="🚀">');
  });

  it("reads back as the same callout", async () => {
    const source = [{ type: "callout", props: { emoji: "❓", backgroundColor: "purple", textAlignment: "center" }, content: [{ type: "text", text: "why ", styles: {} }, { type: "text", text: "so", styles: { italic: true } }] }];
    const html = await editor.blocksToHTMLLossy(source as never);
    const [block] = parseHtml(html);
    expect(block).toMatchObject({ type: "callout", props: { emoji: "❓", backgroundColor: "purple", textAlignment: "center" }, text: "why so", styled: ["so"] });
  });
});
