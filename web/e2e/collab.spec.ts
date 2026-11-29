import { expect, test } from "./fixtures";
import { blockTexts, caretAtEnd, editorLocator, expectHostText, newPage, openFile, status, uniqueName, waitEditable, waitReady, waitServerHolds } from "./helpers";
import { fakeFileId } from "../tests/helpers/server";

const DOC = "# Doc\n\nAlpha line\n\nBeta line\n";

test("two writers type at the same time and both views and the file hold both edits", async ({ browser, server }) => {
  const name = uniqueName("two");
  await server.putFile(name, DOC);
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);

  await caretAtEnd(a.page, "Alpha line");
  await caretAtEnd(c.page, "Beta line");
  await Promise.all([a.page.keyboard.type(" A1 A2 A3", { delay: 25 }), c.page.keyboard.type(" C1 C2 C3", { delay: 25 })]);

  const expected = ["Doc", "Alpha line A1 A2 A3", "Beta line C1 C2 C3"];
  await expect.poll(() => blockTexts(a.page)).toEqual(expected);
  await expect.poll(() => blockTexts(c.page)).toEqual(expected);

  await expect(a.page.locator(".bn-collaboration-cursor__label")).toHaveText("Carol");
  await expect(c.page.locator(".bn-collaboration-cursor__label")).toHaveText("Alice");
  await expect(a.page.getByTestId("users")).toContainText("Carol");
  await expect(c.page.getByTestId("users")).toContainText("Alice");

  await waitServerHolds(a.page);
  await waitServerHolds(c.page);
  await a.context.close();
  await c.context.close();
  await expectHostText(server, name, "# Doc\n\nAlpha line A1 A2 A3\n\nBeta line C1 C2 C3\n");
});

test("a reader sees the live edits of a writer and cannot edit", async ({ browser, server }) => {
  const name = uniqueName("reader");
  await server.putFile(name, DOC);
  const a = await newPage(browser);
  const b = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await waitEditable(a.page);
  await openFile(b.page, server, "bob", name);
  await expect(b.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  await expect(editorLocator(b.page)).toHaveAttribute("contenteditable", "false");
  expect(await blockTexts(b.page)).toEqual(["Doc", "Alpha line", "Beta line"]);

  await caretAtEnd(a.page, "Alpha line");
  await a.page.keyboard.type(" live");
  await expect.poll(() => blockTexts(b.page)).toEqual(["Doc", "Alpha line live", "Beta line"]);
  await expect(b.page.locator(".bn-collaboration-cursor__label")).toHaveText("Alice");

  const block = editorLocator(b.page).locator(".bn-block-content", { hasText: "Beta line" });
  await block.click({ position: { x: 300, y: 8 } });
  await b.page.keyboard.type("nope");
  await b.page.keyboard.press("Enter");
  await b.page.keyboard.type("/");
  await block.dblclick();
  await expect(b.page.locator(".bn-formatting-toolbar")).toHaveCount(0);
  await expect(b.page.locator(".bn-suggestion-menu")).toHaveCount(0);
  await b.page.mouse.move(400, 200);
  await expect(b.page.locator(".bn-side-menu")).toHaveCount(0);
  expect(await blockTexts(b.page)).toEqual(["Doc", "Alpha line live", "Beta line"]);
  expect((await status(b.page)).localUpdates).toBe(0);
  expect(await blockTexts(a.page)).toEqual(["Doc", "Alpha line live", "Beta line"]);
});

test("three pages that open one file with no room at the same time show the content once", async ({ browser, server }) => {
  const name = uniqueName("race");
  await server.putFile(name, DOC);
  const pages = await Promise.all([newPage(browser), newPage(browser), newPage(browser)]);
  const users = ["alice", "carol", "alice"] as const;
  await Promise.all(pages.map(({ page }, i) => page.goto(server.launchUrl(users[i]!, name))));
  await Promise.all(pages.map(({ page }) => waitReady(page)));
  for (const { page } of pages) {
    await expect.poll(() => blockTexts(page)).toEqual(["Doc", "Alpha line", "Beta line"]);
  }
  await expect.poll(async () => (await server.relayInfo(fakeFileId(name)))?.conns).toBe(3);
  for (const { page } of pages) expect((await status(page)).localUpdates).toBe(0);
  const info = await server.relayInfo(fakeFileId(name));
  expect(info?.state).toBe("live");
  expect(info?.edited).toBe(false);
  expect((await server.fakeState(name)).putCount).toBe(0);
});

test("a reader that opens before any writer sees the file, and the live document when a writer joins", async ({ browser, server }) => {
  const name = uniqueName("solo-reader");
  await server.putFile(name, DOC);
  const b = await newPage(browser);
  await openFile(b.page, server, "bob", name);
  expect(await blockTexts(b.page)).toEqual(["Doc", "Alpha line", "Beta line"]);
  await expect(editorLocator(b.page)).toHaveAttribute("contenteditable", "false");
  expect((await server.relayInfo(fakeFileId(name)))?.state).toBe("solo");

  const a = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await waitEditable(a.page);
  await caretAtEnd(a.page, "Beta line");
  await a.page.keyboard.type(" more");
  await expect.poll(() => blockTexts(b.page)).toEqual(["Doc", "Alpha line", "Beta line more"]);
  await expect(b.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
});
