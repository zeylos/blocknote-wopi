import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { GIF_BYTES, assetFile, archiveEntries, docsHostBytes, documentText, parsedBlocks, documentOfHost, pngBytes, waitForHostDocument } from "./docsHelpers";
import { editorBlocks, editorLocator, newPage, openFile, tune, uniqueName, waitEditable, watchForeign } from "./helpers";

const newName = (prefix: string, ext = "docs") => uniqueName(prefix, ext);
const png = assetFile(pngBytes([20, 120, 220], 40, 20));
const text = (value: string) => [{ type: "text", text: value }];
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const SAMPLE = [
  { type: "heading", props: { level: 1 }, content: text("Quarterly plan") },
  { type: "paragraph", content: [...text("Energy "), { type: "math", content: "E = mc^2" }, ...text(" and more.")] },
  { type: "mathBlock", content: text("\\frac{a}{b}") },
  { type: "bulletListItem", content: text("first item") },
  { type: "image", props: { url: `asset:${png.id}`, caption: "A blue box" } },
  { type: "diagram", content: text("graph TD\n  A[Start] --> B[Done]") },
  { type: "codeBlock", props: { language: "ts" }, content: text("const x = 1;") },
];

async function openSample(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[] = SAMPLE, user: "alice" | "bob" = "alice") {
  await tune(page);
  const name = newName("file");
  await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [png] }));
  await openFile(page, server, user, name);
  if (user === "alice") await waitEditable(page);
  return name;
}

const menu = (page: Page) => page.getByTestId("file-menu");
async function choose(page: Page, action: string): Promise<void> {
  await menu(page).click();
  await page.getByTestId(`file-${action}`).click();
}

async function download(page: Page, action: string): Promise<{ name: string; bytes: Buffer }> {
  const [saved] = await Promise.all([page.waitForEvent("download"), choose(page, action)]);
  return { name: saved.suggestedFilename(), bytes: readFileSync(await saved.path()) };
}

const body = (files: Record<string, Uint8Array>): string => new TextDecoder().decode(files["word/document.xml"]);

test.describe("the File menu", () => {
  test("offers the five items to a writer, and the exports and the print to a reader", async ({ browser, page, server }) => {
    const name = await openSample(page, server);
    await menu(page).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Print or save as PDF", "Download as Word (.docx)", "Download as Markdown (.md)", "Import a Markdown file", "Import a Word file"]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    const bob = await newPage(browser);
    await openFile(bob.page, server, "bob", name);
    await expect(editorLocator(bob.page)).toHaveAttribute("contenteditable", "false");
    await menu(bob.page).click();
    await expect(bob.page.getByRole("menuitem")).toHaveText(["Print or save as PDF", "Download as Word (.docx)", "Download as Markdown (.md)"]);
    await bob.context.close();
  });

  test("offers the print only for a Markdown file and a text file", async ({ page, server }) => {
    await tune(page);
    for (const ext of ["md", "txt"]) {
      const name = newName("plain", ext);
      await server.putFile(name, "hello\n");
      await openFile(page, server, "alice", name);
      await menu(page).click();
      await expect(page.getByRole("menuitem")).toHaveText(["Print or save as PDF"]);
    }
  });
});

test.describe("the export", () => {
  test("a Word file: the title for its name, the structure, a formula as Word math, the image, and a diagram as a PNG", async ({ page, server }) => {
    const watch = await watchForeign(page);
    const name = await openSample(page, server);
    const saved = await download(page, "docx");
    expect(saved.name).toBe(`${name.replace(/\.docs$/, "")}.docx`);
    const files = unzipSync(new Uint8Array(saved.bytes));
    const xml = body(files);
    expect(xml).toContain("Quarterly plan");
    expect(xml).toContain("first item");
    expect(xml).toContain("const x = 1;");
    expect(xml).toContain("<m:oMath");
    expect(xml).toContain("<m:f>");
    expect(xml).toContain("A blue box");
    const media = Object.keys(files).filter((entry) => entry.startsWith("word/media/"));
    // The image of the block and the PNG of the diagram that the page draws with Mermaid.
    expect(media.length).toBe(2);
    expect(xml).toContain('descr="graph TD');
    await expect(page.getByTestId("file-notice-items")).toHaveCount(0);
    for (const entry of media) expect([...files[entry]!.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    expect(await watch.list()).toEqual([]);
  });

  test("a Word file holds a PNG for a flowchart, and no note about the source", async ({ page, server }) => {
    await openSample(page, server, [{ type: "diagram", content: text("flowchart LR\n  A[Start] -->|go| B{Choice}\n  B --> C[(Store)]\n  B -.-> D((End))") }]);
    const saved = await download(page, "docx");
    const files = unzipSync(new Uint8Array(saved.bytes));
    const media = Object.keys(files).filter((entry) => entry.startsWith("word/media/"));
    expect(media).toHaveLength(1);
    expect([...files[media[0]!]!.slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    expect(files[media[0]!]!.length).toBeGreaterThan(1000);
    await expect(page.getByTestId("file-notice-items")).toHaveCount(0);
  });

  test("an export of many diagrams does not add to the budget of the page, and no diagram turns into its source", async ({ page, server }) => {
    await page.addInitScript(() => {
      (window as unknown as { __BN_DRAW_TUNING: unknown }).__BN_DRAW_TUNING = { budgetMs: 800, spinMarker: "SPIN", spinMs: 150 };
    });
    const filler = Array.from({ length: 40 }, (_, index) => ({ type: "paragraph", content: text(`filler ${index} ${"words ".repeat(40)}`) }));
    const diagrams = Array.from({ length: 12 }, (_, index) => ({ type: "diagram", content: text(`graph TD\n  A${index}[SPIN ${index}] --> B${index}[Next ${index}]`) }));
    await openSample(page, server, [{ type: "paragraph", content: text("start") }, ...filler, ...diagrams.flatMap((block) => [block, ...filler.slice(0, 20)])]);
    const saved = await download(page, "docx");
    const files = unzipSync(new Uint8Array(saved.bytes));
    expect(Object.keys(files).filter((entry) => entry.startsWith("word/media/"))).toHaveLength(12);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("mw-diagram-trip:")))).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __bnDrawBreaker: { stats: { sum: number } } }).__bnDrawBreaker.stats.sum)).toBeLessThan(800);
  });

  test("a Word file keeps the source of a diagram that does not draw, and names the change", async ({ page, server }) => {
    const bad = "graph TD\n  A@{ shape: icon, img: \"https://example.com/a.png\" }\n  A --> B";
    await openSample(page, server, [
      { type: "paragraph", content: text("before") },
      { type: "diagram", content: text(bad) },
    ]);
    const saved = await download(page, "docx");
    expect(body(unzipSync(new Uint8Array(saved.bytes)))).toContain("example.com/a.png");
    const notice = page.getByTestId("notice-file");
    await expect(notice).toContainText("The editor made the file");
    await expect(page.getByTestId("file-notice-items")).toContainText("A diagram is a code block with its source");
    await page.getByTestId("file-close").click();
    await expect(notice).toHaveCount(0);
  });

  test("a Markdown file: formulas, a Mermaid fence, and the image at the end of the file", async ({ page, server }) => {
    const name = await openSample(page, server);
    const saved = await download(page, "markdown");
    expect(saved.name).toBe(`${name.replace(/\.docs$/, "")}.md`);
    const markdown = saved.bytes.toString("utf8");
    expect(markdown).toContain("# Quarterly plan");
    expect(markdown).toContain("$E = mc^2$");
    expect(markdown).toContain("$$\n\\frac{a}{b}\n$$");
    expect(markdown).toContain("```mermaid\ngraph TD");
    expect(markdown).toContain("```ts\nconst x = 1;\n```");
    expect(markdown).toMatch(/!\[A blue box\]\[img-1\]/);
    expect(markdown.trimEnd().split("\n").at(-1)).toMatch(/^\[img-1\]: data:image\/png;base64,/);
  });

  test("a Markdown file says that the colours are not in it", async ({ page, server }) => {
    await openSample(page, server, [{ type: "paragraph", props: { textColor: "red" }, content: text("red words") }]);
    await download(page, "markdown");
    await expect(page.getByTestId("file-notice-items")).toContainText("Text and background colours are not in the file.");
  });
});

test.describe("the import", () => {
  const importMarkdown = (page: Page, name: string, content: string | Buffer) => page.getByTestId("file-input-markdown").setInputFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(content) });
  const importDocx = (page: Page, name: string, buffer: Buffer) => page.getByTestId("file-input-docx").setInputFiles({ name, mimeType: DOCX, buffer });
  const shown = (page: Page): Locator => editorLocator(page);

  test("a Markdown file goes in at the end, with its formula, its list, and its image uploaded as an asset", async ({ page, server }) => {
    const name = await openSample(page, server, [{ type: "paragraph", content: text("existing paragraph") }]);
    const pngData = Buffer.from(pngBytes([200, 30, 30], 6, 4)).toString("base64");
    await importMarkdown(page, "notes.md", `# Imported title\n\n- one\n- two\n\nInline $a^2$ text.\n\n![shot](data:image/png;base64,${pngData})\n`);
    await expect(page.getByTestId("notice-file")).toHaveCount(0);
    await expect(shown(page)).toContainText("Imported title");
    await expect(shown(page)).toContainText("existing paragraph");
    await expect(shown(page).locator("img")).toHaveCount(1);
    const saved = await waitForHostDocument(server, name, (json) => json.includes("Imported title") && json.includes("asset:"));
    const types = saved.blocks.map((block) => block.type);
    expect(types).toEqual(expect.arrayContaining(["heading", "bulletListItem", "image"]));
    expect(saved.blocks[0]!.type).toBe("paragraph");
    const image = saved.blocks.find((block) => block.type === "image")!;
    expect((image.props as unknown as { url: string }).url).toMatch(/^asset:[0-9a-f]{32}$/);
    expect(Object.keys(archiveEntries(saved.archive)).filter((entry) => entry.startsWith("assets/"))).toHaveLength(1);
  });

  test("a Markdown file goes in at the caret", async ({ page, server }) => {
    await openSample(page, server, [
      { type: "paragraph", content: text("top") },
      { type: "paragraph", content: text("bottom") },
    ]);
    await editorLocator(page).getByText("top").click();
    await page.keyboard.press("End");
    await importMarkdown(page, "mid.md", "# Middle\n");
    await expect
      .poll(async () => ((await editorBlocks(page)) as { content?: { text?: string }[] }[]).map((block) => block.content?.map((part) => part.text ?? "").join("") ?? "").slice(0, 3))
      .toEqual(["top", "Middle", "bottom"]);
  });

  test("a Word file that the export made goes back in, through mammoth in its worker", async ({ page, server }) => {
    await openSample(page, server, [
      { type: "heading", props: { level: 2 }, content: text("Word heading") },
      { type: "paragraph", content: [{ type: "text", text: "bold words", styles: { bold: true } }] },
      { type: "bulletListItem", content: text("a list item") },
    ]);
    const saved = await download(page, "docx");
    await importDocx(page, "back.docx", saved.bytes);
    await expect(page.getByTestId("notice-file")).toHaveCount(0);
    await expect.poll(async () => ((await editorBlocks(page)) as { type: string }[]).filter((block) => block.type === "heading").length).toBe(2);
    const types = ((await editorBlocks(page)) as { type: string }[]).map((block) => block.type);
    expect(types.filter((type) => type === "bulletListItem")).toHaveLength(2);
    await expect(shown(page).getByText("bold words", { exact: true })).toHaveCount(2);
  });

  test("a file that is not a Word file is refused with its reason, and the document does not change", async ({ page, server }) => {
    await openSample(page, server, [{ type: "paragraph", content: text("keep me") }]);
    const before = JSON.stringify(await editorBlocks(page));
    await importDocx(page, "bad.docx", Buffer.from("this is not a zip file"));
    const notice = page.getByTestId("notice-file");
    await expect(notice).toHaveAttribute("data-reason", "not-a-docx");
    await expect(notice).toContainText("The editor did not import the file bad.docx. Nothing changed.");
    await expect(page.getByTestId("file-notice-items")).toContainText("The file is not a Word (.docx) file.");
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  });

  test("a Markdown file that is not UTF-8 text is refused, and a Markdown file with too many blocks names the limit", async ({ page, server }) => {
    await openSample(page, server, [{ type: "paragraph", content: text("keep me") }]);
    const before = JSON.stringify(await editorBlocks(page));
    await importMarkdown(page, "latin.md", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0xff]));
    await expect(page.getByTestId("notice-file")).toHaveAttribute("data-reason", "not-text");
    await page.getByTestId("file-close").click();
    const many = Array.from({ length: 17_100 }, (_, index) => `p${index}`).join("\n\n");
    await importMarkdown(page, "many.md", many);
    await expect(page.getByTestId("notice-file")).toContainText("Nothing changed.", { timeout: 30_000 });
    await expect(page.getByTestId("file-notice-items")).toContainText("more than");
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  });

  test("a reader has no import and no input", async ({ browser, server }) => {
    const alice = await newPage(browser);
    const bob = await newPage(browser);
    const name = newName("reader");
    await server.putFile(name, docsHostBytes(documentText(SAMPLE), { assets: [png] }));
    await openFile(alice.page, server, "alice", name);
    await expect(alice.page.locator('input[type="file"]')).toHaveCount(2);
    await openFile(bob.page, server, "bob", name);
    await expect(bob.page.getByTestId("file-menu")).toBeVisible();
    await expect(bob.page.locator('input[type="file"]')).toHaveCount(0);
    await alice.context.close();
    await bob.context.close();
  });

  test("an image of a Markdown file in GIF stays a GIF", async ({ page, server }) => {
    const name = await openSample(page, server, [{ type: "paragraph", content: text("x") }]);
    await importMarkdown(page, "gif.md", `![dot](data:image/gif;base64,${Buffer.from(GIF_BYTES).toString("base64")})\n`);
    const saved = await waitForHostDocument(server, name, (json) => json.includes("asset:"));
    expect(Object.keys(archiveEntries(saved.archive)).some((entry) => entry.endsWith(".gif"))).toBe(true);
    expect(parsedBlocks(documentOfHost(saved.archive)).some((block) => block.type === "image")).toBe(true);
  });
});

test.describe("the print", () => {
  async function stubPrint(page: Page): Promise<void> {
    await page.addInitScript(() => {
      const state = { calls: 0, lazy: -1, formulas: -1, diagrams: -1 };
      (window as unknown as { __print: typeof state }).__print = state;
      window.print = () => {
        state.calls++;
        state.lazy = document.querySelectorAll(".bn-guard-lazy").length;
        state.formulas = document.querySelectorAll(".katex").length;
        state.diagrams = document.querySelectorAll('[role="img"] svg').length;
      };
    });
  }
  const printed = (page: Page) => page.evaluate(() => (window as unknown as { __print: { calls: number; lazy: number; formulas: number; diagrams: number } }).__print);

  test("draws the formulas and the diagrams that are far from the screen, prints one time, and stops drawing everything", async ({ page, server }) => {
    await stubPrint(page);
    const filler = Array.from({ length: 60 }, (_, index) => ({ type: "paragraph", content: text(`filler ${index} ${"words ".repeat(40)}`) }));
    await openSample(page, server, [
      { type: "paragraph", content: text("start") },
      ...filler,
      { type: "mathBlock", content: text("x^2 + y^2") },
      ...filler,
      { type: "diagram", content: text("graph TD\n  A[Far] --> B[Away]") },
      ...filler,
    ]);
    expect((await printed(page)).calls).toBe(0);
    await expect(page.locator(".katex")).toHaveCount(0);
    await choose(page, "print");
    await expect.poll(async () => (await printed(page)).calls).toBe(1);
    const at = await printed(page);
    expect(at.formulas).toBeGreaterThanOrEqual(1);
    expect(at.diagrams).toBeGreaterThanOrEqual(1);
    expect(at.lazy).toBe(0);
    await expect(page.getByTestId("file-working")).toHaveCount(0);
  });

  test("hides the status bar and the menus, and shows the whole document in the print style", async ({ page, server }) => {
    await stubPrint(page);
    const many = Array.from({ length: 80 }, (_, index) => ({ type: "paragraph", content: text(`line ${index}`) }));
    await openSample(page, server, many);
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".shell-header")).toBeHidden();
    const shell = await page.evaluate(() => ({ overflow: getComputedStyle(document.querySelector(".shell-body")!).overflowY, tall: document.querySelector<HTMLElement>(".shell")!.offsetHeight > window.innerHeight }));
    expect(shell).toEqual({ overflow: "visible", tall: true });
  });

  test("prints the Markdown profile and the text profile too", async ({ page, server }) => {
    await stubPrint(page);
    await tune(page);
    const name = newName("plain-print", "md");
    await server.putFile(name, "# Hello\n");
    await openFile(page, server, "alice", name);
    await choose(page, "print");
    await expect.poll(async () => (await printed(page)).calls).toBe(1);
  });
});
