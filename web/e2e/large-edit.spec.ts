import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, editorLocator, newPage, openFile, pasteTimed, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import { caretInLine, expectHostBytes, lineTexts } from "./txtHelpers";

// One edit is one frame: another page applies each frame alone, so a cut update would make it delete a half-built element.

const POLL = { timeout: 90_000, intervals: [500, 1000, 2000] };

/** Records the size of each update that the page makes itself, and of each update that the relay client applies from the relay. */
async function recordUpdates(page: Page): Promise<void> {
  await page.evaluate(() => {
    const hooks = window.__blocknoteWopi as unknown as { client: { doc: import("yjs").Doc } };
    const w = window as unknown as { __sizes: { local: number[]; remote: number[] } };
    w.__sizes = { local: [], remote: [] };
    // The client marks the updates that it applies from the relay with a symbol.
    hooks.client.doc.on("update", (update: Uint8Array, origin: unknown) => {
      w.__sizes[typeof origin === "symbol" ? "remote" : "local"].push(update.length);
    });
  });
}

const sizes = (page: Page, kind: "local" | "remote") => page.evaluate((k) => (window as unknown as { __sizes: Record<string, number[]> }).__sizes[k]!, kind);

test("txt: two writers, one pastes 16 000 lines, and both pages and the file keep every line", async ({ browser, server }) => {
  test.setTimeout(240_000);
  const name = uniqueName("large-txt", "txt");
  await server.putFile(name, "head\ntail\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);
  await recordUpdates(a.page);
  await recordUpdates(c.page);

  await caretInLine(a.page, 0, "start");
  const lines = Array.from({ length: 16_000 }, (_, i) => `line ${String(i).padStart(8, "0")}`);
  const ms = await pasteTimed(a.page, { "text/plain": `${lines.join("\n")}\n` });
  expect(ms).toBeLessThan(60_000);

  const expected = [...lines, "head", "tail"];
  await expect.poll(async () => (await lineTexts(c.page)).length, POLL).toBe(16_002);
  expect(await lineTexts(c.page)).toEqual(expected);
  expect(await lineTexts(a.page)).toEqual(expected);
  // The update of the paste is above 1 MiB.
  expect(Math.max(...(await sizes(a.page, "local")))).toBeGreaterThan(1 << 20);
  // The second page gets the paste as one update, not as pieces.
  expect(Math.max(...(await sizes(c.page, "remote")))).toBeGreaterThan(1 << 20);

  await waitServerHolds(a.page);
  await a.context.close();
  await c.context.close();
  await expectHostBytes(server, name, `${expected.join("\n")}\n`);
});

test("md: two writers, one pastes 4000 list items, and both pages and the file keep every item", async ({ browser, server }) => {
  test.setTimeout(240_000);
  const name = uniqueName("large-md");
  await server.putFile(name, "# Doc\n\nAlpha line\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);
  await recordUpdates(a.page);
  await recordUpdates(c.page);

  await caretAtEnd(a.page, "Alpha line");
  await a.page.keyboard.press("Enter");
  const items = Array.from({ length: 4000 }, (_, i) => `item ${String(i).padStart(5, "0")}`);
  const markdown = items.map((item) => `- ${item}`).join("\n");
  await pasteTimed(a.page, { "text/plain": markdown, "text/markdown": markdown });

  await expect.poll(async () => (await blockTexts(c.page)).length, POLL).toBe(items.length + 2);
  const expected = ["Doc", "Alpha line", ...items];
  expect(await blockTexts(c.page)).toEqual(expected);
  expect(await blockTexts(a.page)).toEqual(expected);
  // 4000 items make an update of about 1.3 MB: the Markdown path also goes above 1 MiB.
  expect(Math.max(...(await sizes(a.page, "local")))).toBeGreaterThan(1 << 20);
  // The second page gets the paste as one update, not as pieces.
  expect(Math.max(...(await sizes(c.page, "remote")))).toBeGreaterThan(1 << 20);

  await waitServerHolds(a.page);
  await a.context.close();
  await c.context.close();
  const file = new TextDecoder().decode(await server.getFile(name));
  expect([...file.matchAll(/^[*-] (item \d+)$/gm)].map((m) => m[1])).toEqual(items);
});

test("a typed edit still reaches a second page next to a large paste", async ({ browser, server }) => {
  test.setTimeout(240_000);
  const name = uniqueName("large-typed", "txt");
  await server.putFile(name, "head\ntail\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);
  await caretInLine(a.page, 1, "end");
  await pasteTimed(a.page, { "text/plain": Array.from({ length: 3000 }, (_, i) => `\nrow ${i}`).join("") });
  await a.page.keyboard.type(" typed");
  await expect.poll(async () => (await lineTexts(c.page)).at(-1), POLL).toBe("row 2999 typed");
  expect((await lineTexts(c.page)).length).toBe(3002);
  await expect(editorLocator(c.page)).toHaveAttribute("contenteditable", "true");
  await a.context.close();
  await c.context.close();
});
