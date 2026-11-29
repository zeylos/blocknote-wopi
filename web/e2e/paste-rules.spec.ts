import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { caretAtEnd, editorBlocks, editorLocator, expectSurvivesCodec, openFile, pasteItems, pasteTimed, status, tune, uniqueName, waitEditable, waitSelectionSynced } from "./helpers";
import { exerciseLink, recordOpen, watchTabs } from "./linkHelpers";

interface Shape {
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: Shape[];
}

type Server = Parameters<typeof openFile>[1];

async function start(page: Page, server: Server, text: string): Promise<void> {
  await tune(page);
  const name = uniqueName("paste-rules");
  await server.putFile(name, text);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
}

const inlineText = (items: unknown): string =>
  Array.isArray(items) ? (items as { text?: string; content?: unknown }[]).map((item) => item.text ?? inlineText(item.content)).join("") : "";
const kinds = async (page: Page) => ((await editorBlocks(page)) as Shape[]).map((b) => b.type);
const texts = async (page: Page) => ((await editorBlocks(page)) as Shape[]).map((b) => inlineText(b.content));

const CODE = "const a = <div>x &amp; y</div>;\nif (a<b) c();";

test("a paste from VS Code keeps the text byte for byte in a code block", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "vscode-editor-data": '{"mode":"typescriptreact"}', "text/plain": CODE, "text/html": `<pre>${CODE}</pre>` });
  await expect.poll(() => kinds(page)).toEqual(["paragraph", "codeBlock"]);
  const blocks = (await editorBlocks(page)) as Shape[];
  expect(inlineText(blocks[1]!.content)).toBe(CODE);
  expect(blocks[1]!.props?.["language"]).toBe("tsx");
  expectSurvivesCodec(blocks);
});

const PLAIN_BLOCKS: Record<string, string> = {
  codeBlock: "```\nplainzz\n```\n",
  mathBlock: "$$\nplainzz\n$$\n",
  htmlBlock: "<div>\nplainzz\n</div>\n",
  frontMatter: "---\ntitle: plainzz\n---\n\nbody\n",
};

for (const [type, markdown] of Object.entries(PLAIN_BLOCKS)) {
  test(`a paste in a ${type} inserts the text of text/plain as it is`, async ({ page, server }) => {
    await start(page, server, markdown);
    await caretAtEnd(page, "plainzz");
    await pasteItems(page, { "text/plain": "**bold** x\n# no heading", "text/html": "<h1>big</h1>", "vscode-editor-data": '{"mode":"typescript"}' });
    await expect.poll(async () => (await texts(page))[0]).toContain("**bold** x\n# no heading");
    const blocks = (await editorBlocks(page)) as Shape[];
    expect(blocks[0]!.type).toBe(type);
    expect(JSON.stringify(blocks)).not.toContain('"bold":true');
  });
}

test("a paste in a table cell inserts the text with no format", async ({ page, server }) => {
  await start(page, server, "| a | b |\n|---|---|\n| cellzz | 2 |\n");
  await editorLocator(page).locator("td, th", { hasText: "cellzz" }).click();
  await page.keyboard.press("End");
  await waitSelectionSynced(page);
  await pasteItems(page, { "text/plain": "**bold** x" });
  await expect(editorLocator(page)).toContainText("cellzz**bold** x");
  expect(JSON.stringify(await editorBlocks(page))).not.toContain('"bold":true');
});

const MARKDOWN = { "text/markdown": "# H\n\npara" };

async function inMiddle(page: Page, text: string, left: number): Promise<void> {
  await caretAtEnd(page, text);
  await page.keyboard.press("Home");
  for (let i = 0; i < left; i++) await page.keyboard.press("ArrowRight");
  await waitSelectionSynced(page);
  await expect.poll(() => page.evaluate(() => window.__blocknoteWopi!.editor!.prosemirrorView.state.selection.$from.parentOffset)).toBe(left);
}

test("a paste at the start of a block goes before it, and at the end after it", async ({ page, server }) => {
  await start(page, server, "alphabeta\n\nomega\n");
  await inMiddle(page, "omega", 0);
  await pasteItems(page, MARKDOWN);
  await expect.poll(() => texts(page)).toEqual(["alphabeta", "H", "para", "omega"]);
  await caretAtEnd(page, "alphabeta");
  await pasteItems(page, { "text/markdown": "## E\n\nend" });
  await expect.poll(() => texts(page)).toEqual(["alphabeta", "E", "end", "H", "para", "omega"]);
});

test("a paste in the middle of a block splits it and keeps the marks and the links of both halves", async ({ page, server }) => {
  await start(page, server, "x **boldword** [linktext](https://a.example/x) y\n");
  await inMiddle(page, "x boldword", 5);
  await pasteItems(page, MARKDOWN);
  await expect.poll(() => kinds(page)).toEqual(["paragraph", "heading", "paragraph", "paragraph"]);
  const blocks = (await editorBlocks(page)) as Shape[];
  expect(JSON.stringify(blocks[0]!.content)).toContain('"bold":true');
  expect(JSON.stringify(blocks[3]!.content)).toContain('"bold":true');
  expect(JSON.stringify(blocks[3]!.content)).toContain("https://a.example/x");
  expect((await texts(page)).join("|")).toBe("x bol|H|para|dword linktext y");
  expectSurvivesCodec(blocks);
});

test("a paste over a selection deletes the selection first", async ({ page, server }) => {
  await start(page, server, "one two three\n\nsecondblock\n");
  await inMiddle(page, "one two", 4);
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await waitSelectionSynced(page);
  await pasteItems(page, MARKDOWN);
  await expect.poll(() => texts(page)).toEqual(["one ", "H", "para", " three", "secondblock"]);
  await page.keyboard.press("Control+z");
});

test("a paste over a selection that spans blocks deletes it first", async ({ page, server }) => {
  await start(page, server, "one two\n\nmiddle\n\nthree four\n");
  await inMiddle(page, "one two", 4);
  for (let i = 0; i < 2; i++) await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowRight");
  await waitSelectionSynced(page);
  await pasteItems(page, MARKDOWN);
  await expect.poll(async () => (await texts(page)).join("|")).toMatch(/^one \|H\|para\|/);
  expect((await texts(page)).join("|")).not.toContain("middle");
});

test("a paste in a list item splits the item and loses no text", async ({ page, server }) => {
  await start(page, server, "- alphabeta\n  - child\n- last\n");
  await inMiddle(page, "alphabeta", 5);
  await pasteItems(page, { "text/markdown": "- x\n- y" });
  await expect.poll(() => texts(page)).toEqual(["alpha", "x", "y", "beta", "last"]);
  expect(((await editorBlocks(page)) as Shape[])[3]!.children).toHaveLength(1);
});

const timedLimit = 5000;
const deep = (levels: number) => `${"<ul><li>t".repeat(levels)}deep text${"</li></ul>".repeat(levels)}`;

test("an HTML table with a huge colspan makes a small table in a short time", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  const html = '<table><tr><td colspan="10000">xcell</td></tr></table>';
  const ms = await pasteTimed(page, { "text/html": html, "text/plain": "xcell" });
  expect(ms).toBeLessThan(timedLimit);
  await expect(editorLocator(page)).toContainText("xcell");
  expect(await kinds(page)).toContain("table");
  expectSurvivesCodec(await editorBlocks(page));
  const big = await pasteTimed(page, { "text/html": '<table><tr><td colspan="100000" rowspan="100000">ycell</td></tr></table>', "text/plain": "ycell" });
  expect(big).toBeLessThan(timedLimit);
  await expect(editorLocator(page)).toContainText("ycell");
  expectSurvivesCodec(await editorBlocks(page));
});

test("an HTML table with too many cells is pasted as plain text with a notice", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  const row = '<tr><td colspan="100">x</td></tr>';
  const ms = await pasteTimed(page, { "text/html": `<table>${row.repeat(150)}</table>`, "text/plain": "the plain text" });
  expect(ms).toBeLessThan(timedLimit);
  await expect(page.getByTestId("notice-paste-plain")).toBeVisible();
  await expect(editorLocator(page)).toContainText("the plain text");
  expect(await kinds(page)).not.toContain("table");
});

for (const levels of [1000, 100_000]) {
  test(`a list nested ${levels} deep is pasted as plain text with a notice, in a short time`, async ({ page, server }) => {
    await start(page, server, "first\n");
    await caretAtEnd(page, "first");
    const ms = await pasteTimed(page, { "text/html": deep(levels), "text/plain": "the flat text" });
    expect(ms).toBeLessThan(timedLimit);
    await expect(page.getByTestId("notice-paste-plain")).toBeVisible();
    await expect(editorLocator(page)).toContainText("the flat text");
    expect(await kinds(page)).toEqual(["paragraph"]);
    expectSurvivesCodec(await editorBlocks(page));
    await page.getByTestId("paste-close").click();
    await expect(page.getByTestId("notice-paste-plain")).toHaveCount(0);
  });
}

test("a paste that fits in no form shows the refusal notice and changes nothing", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "text/plain": "x".repeat(1_100_000) });
  await expect(page.getByTestId("notice-paste-refused")).toBeVisible();
  expect(await texts(page)).toEqual(["first"]);
});

test("the notices of a paste are in French for a French browser", async ({ browser, server }) => {
  const context = await browser.newContext({ locale: "fr-FR" });
  await tune(context);
  const page = await context.newPage();
  const name = uniqueName("paste-rules-fr");
  await server.putFile(name, "texte\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "texte");
  await pasteItems(page, { "text/html": deep(1000), "text/plain": "texte plat" });
  await expect(page.getByTestId("notice-paste-plain")).toContainText("trop grand ou trop complexe");
  await pasteItems(page, { "text/plain": "x".repeat(1_100_000) });
  await expect(page.getByTestId("notice-paste-refused")).toContainText("n'a pas collé");
  await context.close();
});

// The codec drops the leading spaces of a paragraph, so the indented sample skips the round trip.
const NOT_MARKDOWN: { text: string; texts: string[]; codec: boolean }[] = [
  { text: "# TODO: fix this\nls -la", texts: ["first", "# TODO: fix this", "ls -la"], codec: true },
  { text: "2026. A good year", texts: ["first2026. A good year"], codec: true },
  { text: "x = _y_ + 1", texts: ["firstx = _y_ + 1"], codec: true },
  { text: "    indented code\n- a", texts: ["first", "    indented code", "- a"], codec: false },
];

for (const sample of NOT_MARKDOWN) {
  test(`plain text that is not Markdown stays plain text: ${JSON.stringify(sample.text)}`, async ({ page, server }) => {
    await start(page, server, "first\n");
    await caretAtEnd(page, "first");
    await pasteItems(page, { "text/plain": sample.text });
    await expect.poll(() => texts(page)).toEqual(sample.texts);
    expect(new Set(await kinds(page))).toEqual(new Set(["paragraph"]));
    expect(JSON.stringify(await editorBlocks(page))).not.toMatch(/"italic":true|"bold":true/);
    if (sample.codec) expectSurvivesCodec(await editorBlocks(page));
  });
}

test("plain text with strong evidence of Markdown goes through the codec", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "text/plain": "- one\n- two\n\n```\ncode\n```\n" });
  await expect.poll(() => kinds(page)).toEqual(["paragraph", "bulletListItem", "bulletListItem", "codeBlock"]);
});

test("a long Markdown text is parsed in the worker and the editor stays usable", async ({ page, server }) => {
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  const markdown = Array.from({ length: 1500 }, (_, i) => `Paragraph number ${i} with some words in it.`).join("\n\n");
  expect(markdown.length).toBeGreaterThan(60_000);
  const ms = await pasteTimed(page, { "text/markdown": markdown, "text/plain": markdown });
  expect(ms).toBeLessThan(timedLimit);
  await page.keyboard.type("Z");
  await expect.poll(async () => (await texts(page)).length, { timeout: 30_000 }).toBe(1501);
  const all = (await texts(page)).join("|");
  expect(all.match(/Z/g)).toHaveLength(1);
  expect(all).toContain("Paragraph number 1499 with some words in it.");
  await expect(page.getByTestId("notice-paste-plain")).toHaveCount(0);
});

test("a pasted Markdown link with a javascript address opens nothing by each way", async ({ page, server }) => {
  await recordOpen(page);
  const tabs = watchTabs(page);
  await start(page, server, "first\n");
  await caretAtEnd(page, "first");
  await pasteItems(page, { "text/markdown": "[L-pasted](javascript:alert(1))" });
  const link = editorLocator(page).locator("a", { hasText: "L-pasted" });
  await expect(link).toBeVisible();
  expect((await status(page)).localUpdates).toBeGreaterThan(0);
  await exerciseLink(page, tabs, { id: "script", href: "javascript:alert(1)", permitted: false }, { click: (options) => link.click(options), enter: () => page.keyboard.press("Enter") }, false);
});
