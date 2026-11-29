import { expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, editorLocator, openFile, pasteItems, status, tune, uniqueName, waitEditable, watchForeign } from "./helpers";

async function slashTitles(page: import("@playwright/test").Page): Promise<string[]> {
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  return page.locator(".bn-suggestion-menu-item .bn-mt-suggestion-menu-item-title").allInnerTexts();
}

test("the slash menu of a .md file offers only the block types of the profile", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("slash");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await page.keyboard.type("/");
  const titles = await slashTitles(page);
  expect(titles.length).toBeGreaterThan(8);
  for (const wanted of ["Heading 1", "Heading 6", "Quote", "Numbered List", "Bullet List", "Check List", "Paragraph", "Code Block", "Table", "Divider"]) {
    expect(titles, wanted).toContain(wanted);
  }
  for (const banned of [/toggle/i, /image/i, /video/i, /audio/i, /file/i]) {
    expect(titles.filter((t) => banned.test(t)), String(banned)).toEqual([]);
  }
});

test("the formatting toolbar of a .md file has no colour, alignment, or underline control", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("toolbar");
  await server.putFile(name, "# T\n\nsome text here\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "some text");
  await page.keyboard.press("Shift+Home");
  const toolbar = page.locator(".bn-formatting-toolbar");
  await expect(toolbar).toBeVisible();
  for (const present of ["bold", "italic", "strike", "code", "createLink"]) {
    await expect(toolbar.locator(`[data-test="${present}"]`), present).toHaveCount(1);
  }
  for (const absent of ["colors", "alignTextLeft", "alignTextCenter", "alignTextRight", "underline", "addComment", "addTiptapComment"]) {
    await expect(toolbar.locator(`[data-test="${absent}"]`), absent).toHaveCount(0);
  }
  await toolbar.locator('button[aria-haspopup="menu"]').first().click();
  const options = await page.locator('[role="menuitem"]').allInnerTexts();
  expect(options).toEqual(["Paragraph", "Heading 1", "Heading 2", "Heading 3", "Heading 4", "Heading 5", "Heading 6", "Quote", "Bullet List", "Numbered List", "Check List"]);
});

test("Tab does not indent a paragraph under a paragraph but does indent a list item", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("indent");
  await server.putFile(name, "Para one\n\nPara two\n\n- item a\n- item b\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "Para two");
  await page.keyboard.press("Tab");
  await expect(editorLocator(page).locator(".bn-block-group .bn-block-group")).toHaveCount(0);
  expect((await status(page)).localUpdates).toBe(0);
  await caretAtEnd(page, "item b");
  await page.keyboard.press("Tab");
  await expect(editorLocator(page).locator(".bn-block-group .bn-block-group")).toHaveCount(1);
});

test("ArrowDown on the last block without text adds no block", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("arrow");
  await server.putFile(name, "text\n\n---\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").last().click();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(500);
  expect((await status(page)).localUpdates).toBe(0);
  expect(await blockTexts(page)).toHaveLength(2);
});

test("a dropped file adds no block when the file type has no images", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("drop");
  await server.putFile(name, "text\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], "x.png", { type: "image/png" }));
    const target = document.querySelector(".bn-editor")!;
    target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  await expect(page.getByTestId("notice-media-dropped")).toBeVisible();
  await page.getByTestId("media-close").click();
  await expect(page.getByTestId("notice-media-dropped")).toHaveCount(0);
  // The helper sets `clipboardData` by hand: Firefox gives a synthetic paste event an empty copy of the data.
  await pasteItems(page, {}, true);
  await expect(page.getByTestId("notice-media-dropped")).toBeVisible();
  await page.waitForTimeout(500);
  expect(await blockTexts(page)).toEqual(["text"]);
  await expect(editorLocator(page).locator("img, .bn-file-block-content-wrapper")).toHaveCount(0);
  expect((await status(page)).localUpdates).toBe(0);
});

test("the shortcuts of features that the file type lacks change nothing", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("shortcuts");
  await server.putFile(name, "# T\n\nsome text\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "some text");
  await page.keyboard.press("Shift+Home");
  for (const combo of ["Control+u", "Control+Shift+6"]) await page.keyboard.press(combo);
  await page.waitForTimeout(300);
  await expect(editorLocator(page).locator("u")).toHaveCount(0);
  await expect(editorLocator(page).locator('[data-content-type="toggleListItem"]')).toHaveCount(0);
  expect((await status(page)).localUpdates).toBe(0);
  await page.keyboard.press("Control+b");
  await expect(editorLocator(page).locator("strong")).toHaveCount(1);
});

test("a session makes no request to another origin, also when the menus and the emoji picker open", async ({ page, server }) => {
  const foreign = await watchForeign(page);
  await tune(page);
  const name = uniqueName("offline-net");
  await server.putFile(name, "# T\n\ntext\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "text");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.type(":smi");
  await page.waitForTimeout(800);
  await page.keyboard.press("Escape");
  expect(await foreign.list()).toEqual([]);
});
