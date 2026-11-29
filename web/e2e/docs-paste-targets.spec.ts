import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { assetFile, docsHostBytes, documentText, pngBytes, shownImages, waitForHostDocument } from "./docsHelpers";
import { blockTexts, editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

const png = assetFile(pngBytes([9, 99, 199]), "png");
const t = (text: string, styles: object = {}) => ({ type: "text", text, styles });
const FEATURE_BLOCKS = [
  { type: "paragraph", content: [t("head")] },
  { type: "image", props: { url: `asset:${png.id}`, name: "one.png", caption: "first" } },
  { type: "paragraph", content: [t("middle "), t("bold", { bold: true })] },
];

type Cell = { content: { type?: string; text?: string; styles?: Record<string, unknown> }[] };
type Table = { type: string; content: { rows: { cells: Cell[] }[] } };

async function copyEvent(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const transfer = new DataTransfer();
    const event = new ClipboardEvent("copy", { clipboardData: transfer, bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    document.querySelector(".bn-editor")!.dispatchEvent(event);
    return Object.fromEntries([...transfer.types].map((type) => [type, transfer.getData(type)]));
  });
}

async function pasteData(page: Page, items: Record<string, string>): Promise<void> {
  await page.evaluate((types) => {
    const transfer = new DataTransfer();
    for (const [type, value] of Object.entries(types)) transfer.setData(type, value);
    const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    document.querySelector(".bn-editor")!.dispatchEvent(event);
  }, items);
}

/** Selects from the first to the last block of the list with the editor API, and gives the data of the editor copy. */
async function copyBlocks(page: Page, first: number, last: number): Promise<Record<string, string>> {
  await page.evaluate(
    ([from, to]) => {
      const editor = window.__blocknoteWopi!.editor!;
      editor.focus();
      editor.setSelection(editor.document[from!]!.id, editor.document[to!]!.id);
    },
    [first, last] as const,
  );
  return copyEvent(page);
}

const tableOf = async (page: Page) => ((await editorBlocks(page)) as Table[]).find((block) => block.type === "table")!;
const cellText = (cell: Cell) => cell.content.map((part) => part.text ?? "").join("");

async function openDocs(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[]): Promise<string> {
  await tune(page);
  const name = uniqueName("targets", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [png] }));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
  return name;
}

const emptyTable = { type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [] }, { type: "tableCell", content: [] }] }] } };

test("a copy of three blocks pastes into a table cell as styled inline content, with no markup, in one undo step", async ({ page, server }) => {
  const name = await openDocs(page, server, [...FEATURE_BLOCKS, emptyTable]);
  const data = await copyBlocks(page, 0, 2);
  // The Markdown export of the editor puts the image as HTML.
  expect(data["text/plain"]).toContain("<figure>");
  await editorLocator(page).locator("td").first().click();
  await pasteData(page, data);
  await expect.poll(async () => cellText((await tableOf(page)).content.rows[0]!.cells[0]!)).toBe("head\nmiddle bold");
  const cell = (await tableOf(page)).content.rows[0]!.cells[0]!;
  expect(cell.content.find((part) => part.text === "bold")?.styles).toEqual({ bold: true });
  expect(JSON.stringify(cell)).not.toMatch(/<figure|<img|\*\*|asset:/);
  await expect(page.getByTestId("notice-image-dropped")).toBeVisible();

  await waitServerHolds(page);
  const saved = await waitForHostDocument(server, name, (json) => json.includes("head\\nmiddle "));
  const table = saved.blocks.find((block) => block.type === "table") as unknown as Table;
  const stored = table.content.rows[0]!.cells[0]!;
  expect(cellText(stored)).toBe("head\nmiddle bold");
  expect(JSON.stringify(stored)).toContain('"bold":true');
  expect(JSON.stringify(stored)).not.toMatch(/<figure|<img|\*\*|asset:/);

  await page.keyboard.press("Control+z");
  await expect.poll(async () => cellText((await tableOf(page)).content.rows[0]!.cells[0]!)).toBe("");
});

test("the same copy pastes into a code block and into a math source as the text of the blocks", async ({ page, server }) => {
  await openDocs(page, server, [...FEATURE_BLOCKS, { type: "codeBlock", content: [t("let a = 1;")] }, { type: "mathBlock", content: [t("x")] }]);
  const data = await copyBlocks(page, 0, 2);
  const caretAtEndOf = (type: string) =>
    page.evaluate((blockType) => {
      const editor = window.__blocknoteWopi!.editor!;
      editor.focus();
      editor.setTextCursorPosition((editor.document as { type: string; id: string }[]).find((block) => block.type === blockType)!.id, "end");
    }, type);
  await caretAtEndOf("codeBlock");
  await pasteData(page, data);
  await expect.poll(async () => ((await editorBlocks(page)) as { type: string; content: { text: string }[] }[]).find((b) => b.type === "codeBlock")!.content.map((c) => c.text).join("")).toBe("let a = 1;head\nfirst\nmiddle bold");
  // The source of a math block is hidden until the caret enters the block.
  await caretAtEndOf("mathBlock");
  await pasteData(page, data);
  await expect.poll(async () => ((await editorBlocks(page)) as { type: string; content: { text: string }[] }[]).find((b) => b.type === "mathBlock")!.content.map((c) => c.text).join("")).toBe("xhead\nfirst\nmiddle bold");
  await expect(page.getByTestId("notice-image-dropped")).toBeVisible();
});

const mixed = [
  { type: "paragraph", content: [t("head")] },
  { type: "image", props: { url: `asset:${png.id}`, name: "one.png", caption: "first" } },
  { type: "callout", props: { backgroundColor: "yellow" }, content: [t("call")] },
  { type: "diagram", content: [t("graph TD\n  A-->B")] },
  { type: "paragraph", content: [t("middle "), t("bold", { bold: true })] },
  { type: "codeBlock", content: [t("if (a) {\n    b();\n}")] },
];

test("a copy from a .docs file drops the image with the notice and leaves no empty block in a .md page, and gives the plain text in a .txt page", async ({ browser, server, browserName }) => {
  const source = await browser.newContext({ permissions: browserName === "chromium" ? ["clipboard-read", "clipboard-write"] : [] });
  const sourcePage = await source.newPage();
  await openDocs(sourcePage, server, mixed);
  const data = await copyBlocks(sourcePage, 0, 5);
  // Chromium keeps the data in its own clipboard, and a second page pastes it with the keyboard. Firefox gets the same data in a synthetic event.
  if (browserName === "chromium") {
    await sourcePage.evaluate(() => window.__blocknoteWopi!.editor!.focus());
    await sourcePage.keyboard.press("Control+c");
  }

  const paste = async (page: Page) => {
    if (browserName === "chromium") await page.keyboard.press("Control+v");
    else await pasteData(page, data);
  };

  const mdName = uniqueName("targets", "md");
  await server.putFile(mdName, "start\n");
  const md = await browser.newContext({ permissions: browserName === "chromium" ? ["clipboard-read", "clipboard-write"] : [] });
  const mdPage = await md.newPage();
  await tune(mdPage);
  await openFile(mdPage, server, "alice", mdName);
  await waitEditable(mdPage);
  await editorLocator(mdPage).locator(".bn-block-content").first().click();
  await mdPage.keyboard.press("End");
  await paste(mdPage);
  await expect(mdPage.getByTestId("notice-media-dropped")).toBeVisible();
  await expect.poll(() => blockTexts(mdPage)).toEqual(["start", "head", "first", "call", "graph TD\n  A-->B", "middle bold", "if (a) {\n    b();\n}"]);
  const blocks = (await editorBlocks(mdPage)) as { type: string; props: { language?: string } }[];
  expect(blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph", "paragraph", "paragraph", "codeBlock", "paragraph", "codeBlock"]);
  expect(blocks[4]!.props.language).toBe("mermaid");
  await waitServerHolds(mdPage);
  await expect.poll(async () => Buffer.from(await server.getFile(mdName)).toString("utf8")).toContain("```mermaid\ngraph TD\n  A-->B\n```");
  const markdown = Buffer.from(await server.getFile(mdName)).toString("utf8");
  expect(markdown).not.toMatch(/<figure|<img|asset:/);
  await md.close();

  const txtName = uniqueName("targets", "txt");
  await server.putFile(txtName, "");
  const txt = await browser.newContext({ permissions: browserName === "chromium" ? ["clipboard-read", "clipboard-write"] : [] });
  const txtPage = await txt.newPage();
  await tune(txtPage);
  await openFile(txtPage, server, "alice", txtName);
  await waitEditable(txtPage);
  await editorLocator(txtPage).locator(".bn-block-content").first().click();
  await paste(txtPage);
  // A text file takes text/plain as it is, so it keeps the Markdown export of the editor.
  const exactTexts = async () => ((await editorBlocks(txtPage)) as { content?: { text?: string }[] }[]).map((block) => (block.content ?? []).map((part) => part.text ?? "").join(""));
  await expect.poll(exactTexts).toEqual(data["text/plain"]!.replace(/\r\n?/g, "\n").split("\n"));
  await txt.close();
  await source.close();
});
