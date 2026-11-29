import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, pasteItems, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

const t = (text: string) => ({ type: "text", text });
const SUBARRAY = "\\begin{subarray}\\\\\\end{subarray}";

async function startDocs(page: Page, server: Parameters<typeof openFile>[1], blocks: unknown[]): Promise<void> {
  await tune(page);
  const name = uniqueName("docs-formula-worker", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
}

test("the formula worker loads from our own origin, the policy of the page reports no violation, and a formula draws", async ({ page, server }) => {
  const workers: string[] = [];
  const scripts: string[] = [];
  const consoleErrors: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  page.on("response", (response) => {
    if (/\.js(\?|$)/.test(response.url())) scripts.push(response.url());
  });
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { __violations: string[] }).__violations = violations;
    document.addEventListener("securitypolicyviolation", (event) => violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  await startDocs(page, server, [{ type: "paragraph", content: [t("x "), { type: "math", content: "x^2" }] }]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(1);
  const origin = new URL(page.url()).origin;
  const formulaWorkers = workers.filter((url) => url.includes("katex.worker"));
  expect(formulaWorkers.length).toBe(1);
  expect(new URL(formulaWorkers[0]!).origin).toBe(origin);
  expect(scripts.some((url) => url.includes("katex.worker") && url.startsWith(origin))).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)).toEqual([]);
  expect(consoleErrors.filter((text) => /Content Security Policy|Refused to/i.test(text))).toEqual([]);
});

for (const [extension, content] of [
  ["md", "# Title\n\nA line with $x^2$ and a block\n\n$$\n\\frac{a}{b}\n$$\n"],
  ["txt", "A line with $x^2$.\n"],
] as const) {
  test(`a .${extension} page loads no KaTeX file and no formula worker`, async ({ page, server }) => {
    const urls: string[] = [];
    const workers: string[] = [];
    page.on("request", (request) => urls.push(request.url()));
    page.on("worker", (worker) => workers.push(worker.url()));
    await tune(page);
    const name = uniqueName("plain-page", extension);
    await server.putFile(name, content);
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect(editorLocator(page)).toContainText("A line with");
    expect(urls.filter((url) => /katex|mermaid/i.test(url))).toEqual([]);
    expect(workers.filter((url) => /katex/i.test(url))).toEqual([]);
    expect(urls.some((url) => /\.js(\?|$)/.test(url))).toBe(true);
  });
}

test("a .docs page without a formula makes no formula worker, and a page with one makes exactly one", async ({ page, server }) => {
  const workers: string[] = [];
  page.on("worker", (worker) => workers.push(worker.url()));
  await startDocs(page, server, [{ type: "paragraph", content: [t("no formula here")] }]);
  await expect(editorLocator(page)).toContainText("no formula here");
  expect(workers.filter((url) => url.includes("katex.worker"))).toEqual([]);
  await editorLocator(page).getByText("no formula here").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" $y^2$");
  await expect(page.locator(".bn-editor .katex")).toHaveCount(1);
  expect(workers.filter((url) => url.includes("katex.worker")).length).toBe(1);
});

interface Copied {
  [type: string]: string;
}

/** Selects the first and last block with the editor API and gives the data of the copy event. */
async function copyAll(page: Page): Promise<Copied> {
  return page.evaluate(() => {
    const editor = window.__blocknoteWopi!.editor!;
    editor.focus();
    editor.setSelection(editor.document[0]!.id, editor.document[editor.document.length - 1]!.id);
    const transfer = new DataTransfer();
    const event = new ClipboardEvent("copy", { clipboardData: transfer, bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    document.querySelector(".bn-editor")!.dispatchEvent(event);
    return Object.fromEntries([...transfer.types].map((type) => [type, transfer.getData(type)]));
  });
}

type Part = { type: string; content?: string | { text?: string }[] };
const formulasIn = async (page: Page): Promise<string[]> => {
  const found: string[] = [];
  for (const block of (await editorBlocks(page)) as { type: string; content?: Part[] }[]) {
    if (block.type === "mathBlock") found.push(`block:${(block.content ?? []).map((part) => (part as { text?: string }).text ?? "").join("")}`);
    for (const part of Array.isArray(block.content) ? block.content : []) if (part.type === "math") found.push(`inline:${part.content as string}`);
  }
  return found;
};

test("a copy and a paste inside a document, and into a second document, keep each formula as a formula, drawn or not", async ({ page, server }) => {
  await startDocs(page, server, [
    { type: "paragraph", content: [t("a "), { type: "math", content: "\\frac{a}{b}" }, t(" b "), { type: "math", content: SUBARRAY }] },
    { type: "mathBlock", content: [t("\\sum_{i=1}^{n} i")] },
    { type: "mathBlock", content: [t(SUBARRAY)] },
    { type: "paragraph", content: [t("end")] },
  ]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(2);
  const before = await formulasIn(page);
  expect(before).toEqual(["inline:\\frac{a}{b}", `inline:${SUBARRAY}`, "block:\\sum_{i=1}^{n} i", `block:${SUBARRAY}`]);
  const copied = await copyAll(page);
  expect(copied["text/html"]).toContain('encoding="application/x-tex"');
  expect(copied["text/html"]).toContain("mfrac");
  await expect(page.getByTestId("crashed")).toHaveCount(0);
  // The whole copy (internal type too) into a new paragraph at the end of the same document.
  await page.evaluate(() => {
    const editor = window.__blocknoteWopi!.editor!;
    const last = editor.document[editor.document.length - 1]!;
    editor.setTextCursorPosition(last, "end");
  });
  await page.keyboard.press("Enter");
  await pasteItems(page, copied);
  await expect.poll(async () => (await formulasIn(page)).length).toBe(8);
  expect((await formulasIn(page)).slice(4)).toEqual(before);
  // Only the external HTML (as from another application, or between two documents): the parse rule reads the formulas back.
  await page.evaluate(() => {
    const editor = window.__blocknoteWopi!.editor!;
    editor.setTextCursorPosition(editor.document[editor.document.length - 1]!, "end");
  });
  await page.keyboard.press("Enter");
  await pasteItems(page, { "text/html": copied["text/html"]!, "text/plain": copied["text/plain"] ?? "" });
  await expect.poll(async () => (await formulasIn(page)).length).toBe(12);
  expect((await formulasIn(page)).slice(8)).toEqual(before);
  await waitServerHolds(page);
});

test("a copy of a document with formulas that were never drawn (far from the visible part) gives each source back and makes no crash", async ({ page, server }) => {
  const filler = Array.from({ length: 60 }, (_, i) => ({ type: "paragraph", content: [t(`line ${i} `.repeat(30))] }));
  await startDocs(page, server, [...filler, { type: "paragraph", content: [{ type: "math", content: "\\alpha+\\beta" }] }, { type: "mathBlock", content: [t("\\gamma^2")] }]);
  await expect(page.locator(".bn-editor .katex")).toHaveCount(0);
  const copied = await copyAll(page);
  expect(copied["text/html"]).toContain('<annotation encoding="application/x-tex">\\alpha+\\beta</annotation>');
  expect(copied["text/html"]).toContain('<annotation encoding="application/x-tex">\\gamma^2</annotation>');
  await expect(page.getByTestId("crashed")).toHaveCount(0);
});
