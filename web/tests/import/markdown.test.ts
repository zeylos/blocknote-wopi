// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ImportResult } from "../../src/export/types";
import { ImportRefused } from "../../src/import/errors";
import { importMarkdown } from "../../src/import/markdown";
import { GIF, JPEG, PNG, SVG, WEBP, dataUrl, expectParsed, lossesOf, textOf, types, walk, type Loose } from "./support/check";

const run = async (text: string) => {
  const result = await importMarkdown(text);
  expectParsed(result);
  return result;
};
const first = async (text: string): Promise<Loose> => (await run(text)).blocks[0] as Loose;

describe("importMarkdown: blocks", () => {
  it("maps paragraphs, headings, and dividers", async () => {
    const result = await run("# One\n\n### Three\n\nText\n\n---\n");
    expect(types(result)).toEqual(["heading", "heading", "paragraph", "divider"]);
    expect((result.blocks[1] as Loose).props).toEqual({ level: 3 });
  });

  it("maps the styles of text, with underline from <u>", async () => {
    const block = await first("**b** *i* ~~s~~ `c` <u>u</u> <b>hb</b>\n");
    const runs = block.content as { text: string; styles?: Record<string, boolean> }[];
    const style = (text: string) => runs.find((run) => run.text === text)?.styles;
    expect(style("b")).toEqual({ bold: true });
    expect(style("i")).toEqual({ italic: true });
    expect(style("s")).toEqual({ strike: true });
    expect(style("c")).toEqual({ code: true });
    expect(style("u")).toEqual({ underline: true });
    expect(style("hb")).toEqual({ bold: true });
  });

  it("maps bullet, numbered (with a start), and check lists, nested", async () => {
    const result = await run("- a\n  - b\n\n3. c\n4. d\n\n- [x] done\n- [ ] open\n");
    const all = [...walk(result.blocks)];
    expect(all.map((b) => b.type)).toEqual(["bulletListItem", "bulletListItem", "numberedListItem", "numberedListItem", "checkListItem", "checkListItem"]);
    expect((result.blocks[0] as Loose).children?.[0]?.type).toBe("bulletListItem");
    expect(all[2]!.props).toEqual({ start: 3 });
    expect(all[4]!.props).toEqual({ checked: true });
    expect(all[5]!.props).toBeUndefined();
  });

  it("maps a quote and a code block with its language", async () => {
    const result = await run("> quoted\n\n```ts\nlet a = 1;\n```\n\n```\nplain\n```\n");
    expect(types(result)).toEqual(["quote", "codeBlock", "codeBlock"]);
    expect((result.blocks[1] as Loose).props).toEqual({ language: "ts" });
    expect(textOf((result.blocks[1] as Loose).content)).toBe("let a = 1;");
    expect((result.blocks[2] as Loose).props).toBeUndefined();
  });

  it("maps a fenced mermaid block to a diagram", async () => {
    const block = await first("```mermaid\ngraph TD\n  A-->B\n```\n");
    expect(block.type).toBe("diagram");
    expect(textOf(block.content)).toBe("graph TD\n  A-->B");
  });

  it("maps math blocks and inline math to the formula types", async () => {
    const result = await run("Inline $a^2$ and $$b$$ here.\n\n$$\nx = y\n$$\n");
    const paragraph = result.blocks[0] as Loose;
    expect((paragraph.content as { type: string; content?: string }[]).filter((item) => item.type === "math").map((item) => item.content)).toEqual(["a^2", "b"]);
    expect(result.blocks[1]).toMatchObject({ type: "mathBlock" });
    expect(textOf((result.blocks[1] as Loose).content)).toBe("x = y");
  });

  it("maps the five alert kinds to callouts with an emoji", async () => {
    const kinds = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"];
    const result = await run(kinds.map((kind) => `> [!${kind}]\n> Text ${kind}`).join("\n\n"));
    expect(types(result)).toEqual(Array(5).fill("callout"));
    const emojis = result.blocks.map((block) => (block as Loose).props?.["emoji"]);
    expect(new Set(emojis).size).toBe(5);
    expect(textOf((result.blocks[1] as Loose).content)).toBe("Text TIP");
  });

  it("keeps the emoji after a NOTE alert as the emoji of the callout", async () => {
    const block = await first("> [!NOTE]\n> 🔥 Hot topic\n");
    expect(block.props).toEqual({ emoji: "🔥" });
    expect(textOf(block.content)).toBe("Hot topic");
  });

  it("keeps the text of a quote with an unknown alert tag", async () => {
    const block = await first("> [!FOO]\n> body\n");
    expect(block.type).toBe("quote");
    expect(textOf(block.content)).toContain("[!FOO]");
    expect(textOf(block.content)).toContain("body");
  });

  it("maps the page break comment", async () => {
    expect(types(await run("a\n\n<!-- pagebreak -->\n\nb\n"))).toEqual(["paragraph", "pageBreak", "paragraph"]);
  });

  it("maps a GFM table with its alignment and one header row", async () => {
    const block = await first("| a | b |\n|:-:|--:|\n| 1 | 2 |\n");
    const table = block.content as { headerRows?: number; rows: { cells: { props?: Record<string, unknown> }[] }[] };
    expect(table.headerRows).toBe(1);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]!.cells[0]!.props).toEqual({ textAlignment: "center" });
    expect(table.rows[0]!.cells[1]!.props).toEqual({ textAlignment: "right" });
  });

  it("reads a link, a reference link, and drops an address that is not http, https, or mailto", async () => {
    const result = await run("[a](https://x.test) [b][r] [c](javascript:alert(1)) [d](./local.md) <mailto:me@x.test>\n\n[r]: https://ref.test\n");
    const links = ((result.blocks[0] as Loose).content as { type: string; href?: string }[]).filter((item) => item.type === "link").map((item) => item.href);
    expect(links).toEqual(["https://x.test", "https://ref.test", "mailto:me@x.test"]);
    expect(lossesOf(result)).toEqual({ "link-dropped": 2 });
    expect(textOf((result.blocks[0] as Loose).content)).toContain("c");
  });

  it("gives the text of footnotes", async () => {
    const result = await run("Word[^1].\n\n[^1]: The note.\n");
    expect(textOf((result.blocks[0] as Loose).content)).toBe("Word[1].");
    expect(textOf((result.blocks[1] as Loose).content)).toBe("[1] The note.");
    expect(lossesOf(result)).toEqual({ footnote: 1 });
  });

  it("gives the text of a definition list and of front matter", async () => {
    const result = await run("---\ntitle: x\n---\n\nTerm\n: Meaning\n");
    expect(result.blocks[0]).toMatchObject({ type: "codeBlock", props: { language: "yaml" } });
    expect(textOf((result.blocks[1] as Loose).content)).toContain("Term");
  });
});

describe("importMarkdown: HTML", () => {
  const table = '<table><tr><th colspan="2">Head <strong>b</strong></th></tr><tr><td rowspan="2">a</td><td>b</td></tr><tr><td>c $x^2$</td></tr></table>';

  it("maps the HTML table of our export, with spans", async () => {
    const block = await first(`${table}\n`);
    expect(block.type).toBe("table");
    const content = block.content as { headerRows?: number; rows: { cells: { props?: Record<string, unknown>; content: unknown[] }[] }[] };
    expect(content.headerRows).toBe(1);
    expect(content.rows[0]!.cells[0]!.props).toEqual({ colspan: 2 });
    expect(content.rows[1]!.cells[0]!.props).toEqual({ rowspan: 2 });
    expect(content.rows[2]!.cells[0]!.content).toEqual([{ type: "text", text: "c " }, { type: "math", content: "x^2" }]);
  });

  it("turns another HTML block into a paragraph of its text and counts a loss", async () => {
    const result = await run('<details>\n<summary>Open</summary>\n</details>\n\n<div align="center"><img src="x.png" alt="logo"></div>\n');
    expect(types(result)).toContain("paragraph");
    expect(result.blocks.map((block) => textOf((block as Loose).content)).join("|")).toContain("Open");
    expect(lossesOf(result)["html"]).toBeGreaterThanOrEqual(2);
  });

  it("counts a loss for an inline tag with the name of an Object property", async () => {
    const result = await run("a <constructor>x</constructor> b\n");
    expect(lossesOf(result)).toEqual({ html: 2 });
  });

  it("counts a video and an audio element under the loss media, and makes no media block", async () => {
    const result = await run('<video src="a.mp4"></video>\n\ntext <audio src="a.wav"></audio> more\n');
    expect(lossesOf(result)["media"]).toBeGreaterThanOrEqual(2);
    expect(types(result).filter((type) => ["video", "audio", "file"].includes(type))).toEqual([]);
  });

  it("does not accept a table with another element in it", async () => {
    const result = await run('<table><tr><td><div onclick="x()">cell</div></td></tr></table>\n');
    expect(types(result)).toEqual(["paragraph"]);
    expect(lossesOf(result)).toEqual({ html: 1 });
  });

  it("never keeps the script of an HTML block", async () => {
    const result = await run('<script>alert("x")</script>\n\ntext after\n');
    expect(JSON.stringify(result.blocks)).not.toContain("alert");
    expect(JSON.stringify(result.blocks)).toContain("text after");
    const inline = await run('a <img src=x onerror=alert(1)> b <script>evil()</script> c\n');
    expect(JSON.stringify(inline.blocks)).not.toContain("onerror");
  });
});

describe("importMarkdown: images", () => {
  it("reads a data image in the text and sniffs its type from the bytes", async () => {
    const result = await run(`![cap](${dataUrl(PNG)})\n\n![two](${dataUrl(JPEG, "image/png")})\n\n![gif](${dataUrl(GIF)})\n\n![w](${dataUrl(WEBP)})\n`);
    expect([...result.images.values()].map((image) => image.type)).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp"]);
    expect(result.blocks[0]).toMatchObject({ type: "image", props: { url: "import:img1", caption: "cap" } });
    expect(result.losses).toEqual([]);
  });

  it("reads reference definitions at the end of the file, also above the size limit of the codec", async () => {
    const big = new Uint8Array(400 * 1024);
    big.set(PNG);
    const text = `![a][img-1]\n\n![b][img-2]\n\n[img-1]: ${dataUrl(big)}\n[img-2]: ${dataUrl(big)}\n`;
    expect(text.length).toBeGreaterThan(256 * 1024);
    const result = await run(text);
    expect(types(result)).toEqual(["image", "image"]);
    expect(result.images.size).toBe(2);
    expect(result.images.get("img1")!.bytes.length).toBe(big.length);
  });

  it("uses one upload for a definition that two images share", async () => {
    const result = await run(`![a][i]\n\n![b][i]\n\n[i]: ${dataUrl(PNG)}\n`);
    expect(result.images.size).toBe(1);
  });

  it("counts an SVG, a wrong type, and bad base64 as a loss", async () => {
    const result = await run(`![s](${dataUrl(SVG, "image/svg+xml")})\n\n![t](${dataUrl(new Uint8Array([1, 2, 3, 4]), "image/png")})\n\n![x](data:image/png;base64,@@@)\n`);
    expect(result.images.size).toBe(0);
    expect(lossesOf(result)).toEqual({ "image-type": 3 });
    expect(types(result)).not.toContain("image");
  });

  it("makes a remote image a link and counts a loss", async () => {
    const result = await run("![logo](https://x.test/a.png)\n\n![](http://x.test/b.png)\n\n![rel](./c.png)\n");
    const first = (result.blocks[0] as Loose).content as { type: string; href?: string }[];
    expect(first[0]).toMatchObject({ type: "link", href: "https://x.test/a.png" });
    expect(textOf(first)).toBe("logo");
    expect(((result.blocks[1] as Loose).content as { href?: string }[])[0]!.href).toBe("http://x.test/b.png");
    expect(result.images.size).toBe(0);
    expect(lossesOf(result)).toEqual({ "image-remote": 3 });
  });

  it("splits a paragraph at an image", async () => {
    const result = await run(`before ![i](${dataUrl(PNG)}) after\n`);
    expect(types(result)).toEqual(["paragraph", "image", "paragraph"]);
  });

  it("counts an image above a bound as a loss and does not cut the rest", async () => {
    const big = new Uint8Array(11 * 1024 * 1024);
    big.set(PNG);
    const result = await run(`![big](${dataUrl(big)})\n\nafter\n`);
    expect(result.images.size).toBe(0);
    expect(lossesOf(result)).toEqual({ "image-size": 1 });
    expect(types(result)).toEqual(["paragraph", "paragraph"]);
  });

  it("refuses more than 200 images with a limit text", async () => {
    const lines = Array.from({ length: 201 }, (_, i) => `![i${i}][r${i}]\n\n[r${i}]: ${dataUrl(Uint8Array.from([...PNG, i]))}\n`).join("\n");
    const error = await importMarkdown(lines).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    expect((error as ImportRefused).reason).toBe("too-complex");
    expect((error as ImportRefused).limit).toBe("200 images");
  });

  it("refuses images above 100 MiB in all", async () => {
    const parts = Array.from({ length: 11 }, (_, i) => {
      const bytes = new Uint8Array(9.5 * 1024 * 1024);
      bytes.set(PNG);
      bytes[100] = i;
      return `![i${i}](${dataUrl(bytes)})`;
    });
    const error = await importMarkdown(parts.join("\n\n")).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    expect((error as ImportRefused).reason).toBe("too-large");
    expect((error as ImportRefused).limit).toBe("100 MiB of images in all");
  }, 60_000);

  it("gives a long data address back unchanged in code, inline code, and a formula", async () => {
    const url = dataUrl(new Uint8Array(3000).fill(65));
    const result = await run("```\n" + `![x](${url})\n[d]: ${url}\n` + "```\n\nInline `![y](" + url + ")` code.\n");
    const text = [...walk(result.blocks)].map((b) => textOf(b.content)).join("\n");
    expect(text).toContain(`![x](${url})\n[d]: ${url}`);
    expect(text).toContain(`![y](${url})`);
    expect(text).not.toContain("data-import-");
    expect(lossesOf(result)).toEqual({});
  });
});

describe("importMarkdown: refusals", () => {
  const refused = async (text: string): Promise<ImportRefused> => {
    const error = await importMarkdown(text).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRefused);
    return error as ImportRefused;
  };

  it("refuses a text above the size of the codec, with the reason and the limit", async () => {
    const error = await refused("a".repeat(1100 * 1024));
    expect(error.reason).toBe("too-large");
    expect(error.limit).toContain("1048576");
  });

  it("refuses 10 000 nested quotes", async () => {
    const error = await refused(`${"> ".repeat(10_000)}x\n`);
    expect(["too-deep", "too-complex"]).toContain(error.reason);
    expect(error.limit).toBeTruthy();
  });

  it("refuses a formula above the limit of the docs profile", async () => {
    const error = await refused(`$${"x".repeat(600)}$\n`);
    expect(error.reason).toBe("too-complex");
    expect(error.limit).toContain("512");
  });

  it("refuses a diagram above the limit", async () => {
    const error = await refused(`\`\`\`mermaid\n${"A-->B\n".repeat(200)}\`\`\`\n`);
    expect(error.reason).toBe("too-complex");
  });

  it("refuses more than 17 000 blocks", async () => {
    const error = await refused(`${"- x\n".repeat(17_001)}`);
    expect(error.reason).toBe("too-complex");
  });

  it("refuses a text of 141 MiB", async () => {
    const error = await refused("a".repeat(141 * 1024 * 1024));
    expect(error.reason).toBe("too-large");
    expect(error.limit).toBe("140 MiB of text");
  });

  // Some inputs make the codec slow (the page runs it in a worker with a time limit): these ones end at once in the unit test.
  it.each(["*", "_", "`", "~", "<", "!", "\\", "$", "|", "&"])("reads a 256 KiB text of only %s without another error", async (unit) => {
    const outcome = await importMarkdown(unit.repeat(256 * 1024 / unit.length)).then(
      (result) => result,
      (error: unknown) => error,
    );
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(ImportRefused);
    else expectParsed(outcome as ImportResult);
  }, 60_000);

  it("reads a 30 MiB data image as a loss, not as a crash", async () => {
    const big = new Uint8Array(30 * 1024 * 1024);
    big.set(PNG);
    const result = await run(`![big][i]\n\n[i]: ${dataUrl(big)}\n`);
    expect(lossesOf(result)).toEqual({ "image-size": 1 });
  });
});
