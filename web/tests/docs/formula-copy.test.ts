// @vitest-environment jsdom
import { BlockNoteEditor } from "@blocknote/core";
import katex from "katex";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { formulaRenderer } from "../../src/profiles/docs/formula-service";
import { installDomPolyfills } from "../markdown/support/dom";
import { profile } from "./support/profile";
import { useInProcessFormulas } from "./support/formulaWorker";

installDomPolyfills();

let editor: BlockNoteEditor;
beforeAll(() => {
  editor = BlockNoteEditor.create({ schema: profile.schema }) as unknown as BlockNoteEditor;
});
beforeEach(() => {
  useInProcessFormulas();
});
afterEach(() => vi.restoreAllMocks());

const SUBARRAY = "\\begin{subarray}\\\\\\end{subarray}";
const inline = (source: string) => [{ type: "paragraph", content: [{ type: "text", text: "a ", styles: {} }, { type: "math", content: source }] }];
const block = (source: string) => [{ type: "mathBlock", content: [{ type: "text", text: source, styles: {} }] }];

const copyOf = async (blocks: unknown[]): Promise<string> => editor.blocksToHTMLLossy(blocks as never);

function formulasOf(html: string): { type: string; text: string }[] {
  const blocks = editor.tryParseHTMLToBlocks(html) as unknown as { type: string; content?: { type?: string; text?: string; content?: string }[] }[];
  const found: { type: string; text: string }[] = [];
  for (const item of blocks) {
    if (item.type === "mathBlock") found.push({ type: "mathBlock", text: (item.content ?? []).map((part) => part.text ?? "").join("") });
    for (const part of item.content ?? []) if (part.type === "math") found.push({ type: "math", text: part.content ?? "" });
  }
  return found;
}

async function draw(source: string, isInline: boolean): Promise<void> {
  const node = formulaRenderer().open(() => undefined);
  node.want(source, isInline);
  await vi.waitFor(() => expect(formulaRenderer().peek(source, isInline)).toBeDefined(), { timeout: 5_000 });
}

describe("the copy of a formula", () => {
  it("makes no KaTeX call on the main thread, for a formula that was never drawn", async () => {
    const spy = vi.spyOn(katex, "renderToString");
    const html = await copyOf([...inline("x^2+y"), ...block("\\frac{a}{b}")]);
    expect(spy).not.toHaveBeenCalled();
    expect(html).toContain("<math");
    expect(html).toContain('<annotation encoding="application/x-tex">x^2+y</annotation>');
  });

  it("reads back as the same inline formula and the same math block, for a formula that was never drawn", async () => {
    expect(formulasOf(await copyOf(inline("x^2+y")))).toEqual([{ type: "math", text: "x^2+y" }]);
    expect(formulasOf(await copyOf(block("\\frac{a}{b}")))).toEqual([{ type: "mathBlock", text: "\\frac{a}{b}" }]);
  });

  it("uses the MathML of a finished render, and reads back as the same formula", async () => {
    await draw("\\frac{a}{b}", true);
    const spy = vi.spyOn(katex, "renderToString");
    const html = await copyOf(inline("\\frac{a}{b}"));
    expect(spy).not.toHaveBeenCalled();
    expect(html).toContain("<mfrac>");
    expect(formulasOf(html)).toEqual([{ type: "math", text: "\\frac{a}{b}" }]);
  });

  it("does not throw for the subarray formula, and gives the source back, inline and in a block", async () => {
    for (const phase of ["before", "after"]) {
      if (phase === "after") {
        await draw(SUBARRAY, true);
        await draw(SUBARRAY, false);
      }
      expect(formulasOf(await copyOf(inline(SUBARRAY)))).toEqual([{ type: "math", text: SUBARRAY }]);
      expect(formulasOf(await copyOf(block(SUBARRAY)))).toEqual([{ type: "mathBlock", text: SUBARRAY }]);
    }
  });

  it("keeps a formula that defines a macro as a formula, and escapes markup in the source", async () => {
    const source = "\\def\\x{a<b}\\x & </annotation><img src=x onerror=alert(1)>";
    const html = await copyOf(inline(source));
    expect(html).not.toContain("<img");
    expect(formulasOf(html)).toEqual([{ type: "math", text: source }]);
  });

  it("writes plain code for a formula above the length limit, and does not throw", async () => {
    const source = "x+".repeat(400);
    const html = await copyOf(inline(source));
    expect(html).toContain("<code>");
    expect(html).not.toContain("<math");
  });

  it("writes the source in a code element when the render service itself throws", async () => {
    vi.spyOn(formulaRenderer(), "peek").mockImplementation(() => {
      throw new Error("broken memo");
    });
    const html = await copyOf([...inline("x^2"), ...block("y^2")]);
    expect(html).toContain("<code>x^2</code>");
    expect(html).toContain("<pre><code>y^2</code></pre>");
  });
});
