import { expect, test } from "./fixtures";
import { caretAtEnd, editorBlocks, editorLocator, expectSurvivesCodec, openFile, pasteItems, status, tune, uniqueName, waitEditable, watchForeign } from "./helpers";

interface Shape {
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Shape[];
}

const kinds = (blocks: unknown[]) => (blocks as Shape[]).map((b) => b.type);

const fileNameOf = (page: import("@playwright/test").Page) => page.getByTestId("file-name").innerText();

async function start(page: import("@playwright/test").Page, server: Parameters<typeof openFile>[1], text: string) {
  await tune(page);
  const name = uniqueName("paste");
  await server.putFile(name, text);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
}

test("a paste of Markdown text goes through the codec", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "text/plain": "# Title\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n> q\n\n```js\ncode\n```\n" });
  await expect.poll(async () => kinds(await editorBlocks(page))).toEqual(["paragraph", "heading", "bulletListItem", "bulletListItem", "table", "quote", "codeBlock"]);
  expectSurvivesCodec(await editorBlocks(page));
});

test("a paste of text with no Markdown syntax stays plain text", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "text/plain": " and more words" });
  await expect(editorLocator(page)).toContainText("first and more words");
  expect(kinds(await editorBlocks(page))).toEqual(["paragraph"]);
  expectSurvivesCodec(await editorBlocks(page));
});

test("a paste in a code block stays plain text", async ({ page, server }) => {
  await start(page, server, "```\ncode\n```\n");
  await caretAtEnd(page, "code");
  await pasteItems(page, { "text/plain": "# not a heading" });
  await expect(editorLocator(page)).toContainText("code# not a heading");
  expect(kinds(await editorBlocks(page))).toEqual(["codeBlock"]);
});

test("a paste of HTML holds only what the file type stores, and loses no text", async ({ page, server }) => {
  const foreign = await watchForeign(page);
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  const html = [
    '<p style="color:red;background-color:yellow;text-align:center">alpha <u>under</u> <span style="color:red">red</span></p>',
    "<h2>head</h2><ul><li>item<p>child text</p><ul><li>deep</li></ul></li></ul>",
    '<table><tr><th colspan="2">hh</th><th>cc</th></tr><tr><td rowspan="2">aa</td><td>bb</td><td>c2</td></tr><tr><td>dd</td><td>ee</td></tr></table>',
    "<blockquote><p>q1</p><p>q2</p></blockquote><pre><code>pre text</code></pre><hr>",
    '<img src="data:image/png;base64,iVBORw0KGgo=" alt="pic"><img src="http://localhost:1/never.png">',
  ].join("");
  await pasteItems(page, { "text/html": html });
  await expect(page.getByTestId("notice-media-dropped")).toBeVisible();
  const blocks = await editorBlocks(page);
  const json = JSON.stringify(blocks);
  for (const banned of ['"textColor":"red"', '"backgroundColor":"yellow"', '"textAlignment":"center"', "underline", '"colspan":2', '"rowspan":2', '"isToggleable":true', '"image"']) {
    expect(json, banned).not.toContain(banned);
  }
  const text = [...json.matchAll(/"text":"([^"]*)"/g)].map((m) => m[1]).join("|");
  for (const word of ["alpha under red", "head", "item", "child text", "deep", "hh", "cc", "aa", "bb", "c2", "dd", "ee", "q1", "pre text"]) expect(text, word).toContain(word);
  expectSurvivesCodec(blocks);
  expect(await foreign.list()).toEqual([]);
});

test("a paste of an image file makes no block and shows the notice, and the notice closes", async ({ page, server }) => {
  await start(page, server, "text\n");
  await caretAtEnd(page, "text");
  await pasteItems(page, {}, true);
  await expect(page.getByTestId("notice-media-dropped")).toContainText("cannot store images");
  expect(kinds(await editorBlocks(page))).toEqual(["paragraph"]);
  expect((await status(page)).localUpdates).toBe(0);
  await page.getByTestId("media-close").click();
  await expect(page.getByTestId("notice-media-dropped")).toHaveCount(0);
});

test("the notice is in French for a French browser", async ({ browser, server }) => {
  const context = await browser.newContext({ locale: "fr-FR" });
  await tune(context);
  const page = await context.newPage();
  const name = uniqueName("paste-fr");
  await server.putFile(name, "texte\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "texte");
  await pasteItems(page, {}, true);
  await expect(page.getByTestId("notice-media-dropped")).toContainText("ne peut pas stocker d'images");
  await context.close();
});

test("a reader cannot paste", async ({ page, browser, server }) => {
  await start(page, server, "text\n");
  const reader = await (await browser.newContext()).newPage();
  await tune(reader);
  await openFile(reader, server, "bob", await fileNameOf(page));
  await expect(editorLocator(reader)).toHaveAttribute("contenteditable", "false");
  await pasteItems(reader, { "text/plain": "# Title\n\nmore" });
  await reader.waitForTimeout(300);
  expect(kinds(await editorBlocks(reader))).toEqual(["paragraph"]);
  expect(JSON.stringify(await editorBlocks(reader))).not.toContain("Title");
  await reader.context().close();
});
