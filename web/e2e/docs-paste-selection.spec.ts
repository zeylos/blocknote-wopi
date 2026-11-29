import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";

const t = (text: string) => ({ type: "text", text, styles: {} });
const cell = (text: string) => ({ type: "tableCell", content: [t(text)] });
type Cell = { content: { text?: string }[] };
const cellsOf = async (page: Page) =>
  ((await editorBlocks(page)) as { type: string; content: { rows: { cells: Cell[] }[] } }[])
    .find((block) => block.type === "table")!
    .content.rows.map((row) => row.cells.map((c) => c.content.map((part) => part.text ?? "").join("")));

async function openDocs(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[]) {
  await tune(page);
  const name = uniqueName("paste-fix", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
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

test("a paste over two cells that the mouse selected goes into the first cell, and one undo restores both", async ({ page, server }) => {
  await openDocs(page, server, [{ type: "table", content: { type: "tableContent", rows: [{ cells: [cell("alpha"), cell("beta")] }, { cells: [cell("gamma"), cell("delta")] }] } }, { type: "paragraph", content: [t("after")] }]);
  const a = (await editorLocator(page).getByText("alpha").boundingBox())!;
  const b = (await editorLocator(page).getByText("beta").boundingBox())!;
  await page.mouse.move(a.x + 5, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 20, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  expect(await page.locator(".selectedCell").count()).toBe(2);
  await pasteData(page, { "text/html": "<p>PASTED <b>bold</b></p>", "text/plain": "PASTED bold" });
  await expect.poll(async () => (await cellsOf(page))[0]![0]).toBe("PASTED bold");
  expect(await cellsOf(page)).toEqual([["PASTED bold", "beta"], ["gamma", "delta"]]);
  await expect(page.locator("[data-testid^=notice]")).toHaveCount(0);
  await page.evaluate(() => window.__blocknoteWopi!.editor!.undo());
  await expect.poll(async () => cellsOf(page)).toEqual([["alpha", "beta"], ["gamma", "delta"]]);
});

test("a paste over a selection from a paragraph into a cell is refused with its own notice, and changes nothing", async ({ page, server }) => {
  await openDocs(page, server, [{ type: "paragraph", content: [t("before")] }, { type: "table", content: { type: "tableContent", rows: [{ cells: [cell("alpha"), cell("beta")] }] } }]);
  const before = await editorBlocks(page);
  const a = (await editorLocator(page).getByText("before").boundingBox())!;
  const b = (await editorLocator(page).getByText("alpha").boundingBox())!;
  await page.mouse.move(a.x + 5, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 20, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  await pasteData(page, { "text/html": "<p>PASTED</p>", "text/plain": "PASTED" });
  await expect(page.getByTestId("notice-paste-selection")).toContainText("Select cells of one table only");
  await expect(page.getByTestId("notice-paste-refused")).toHaveCount(0);
  expect(await editorBlocks(page)).toEqual(before);
});

test("a paste of HTML into a code block keeps text/plain byte for byte", async ({ page, server }) => {
  await openDocs(page, server, [{ type: "codeBlock", content: [t("#")] }]);
  await editorLocator(page).locator('[data-content-type="codeBlock"]').click();
  await page.keyboard.press("Control+End");
  const code = "def f(x):\n    if x:\n\treturn  1\n    return 0";
  const html = `<div><span>def f(x):</span></div><div><span>    if x:</span></div><div><span>\treturn  1</span></div><div><span>    return 0</span></div>`;
  await pasteData(page, { "text/html": html, "text/plain": code });
  await expect
    .poll(async () => ((await editorBlocks(page)) as { content: { text: string }[] }[])[0]!.content.map((part) => part.text).join(""))
    .toBe(`#${code}`);
});
