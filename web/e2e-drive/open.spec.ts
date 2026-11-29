import { DriveUser, storedBytes, uniqueName } from "./drive";
import { blockTexts, expect, expectStored, openAs, openEditor, test, typeAtEnd, waitEditable, watchStoredPush } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";
// The room writes the file 10 s after the last user leaves (the close grace). The wait is more than twice that.
const AFTER_CLOSE_MS = 25_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("opening a file shows the content and writes nothing", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("open"), SOURCE);
  const before = await alice.detail(item);
  const bytesBefore = await storedBytes(item);

  const { context, page, problems } = await openAs(browser, alice, item);
  await waitEditable(page);
  expect(await blockTexts(page)).toEqual(["Title", "First paragraph.", "Second paragraph."]);
  await page.getByText("First paragraph.").click();
  await page.waitForTimeout(3000);
  expect(problems()).toEqual([]);
  await page.close();
  await context.close();
  await pause(AFTER_CLOSE_MS);

  const after = await alice.detail(item);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.size).toBe(before.size);
  expect((await storedBytes(item)).equals(bytesBefore)).toBe(true);
  expect(bytesBefore.toString("utf8")).toBe(SOURCE);

  // Positive control: an edit of the same file IS written within the same delay (a closed page pushes at once), so the check above could fail.
  const second = await openAs(browser, alice, item);
  await typeAtEnd(second.page, "First paragraph.", " Control.");
  await second.page.close();
  await expectStored(item, "# Title\n\nFirst paragraph. Control.\n\nSecond paragraph.\n", AFTER_CLOSE_MS);
  await second.context.close();
});

test("a zero-byte file opens, takes text, and saves", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("empty"), "");
  expect((await alice.detail(item)).size).toBe(0);

  const { context, page } = await openAs(browser, alice, item);
  await waitEditable(page);
  expect(await blockTexts(page)).toEqual([""]);
  await page.locator(".bn-block-content").first().click();
  await page.keyboard.type("Hello from an empty file");
  await expectStored(item, "Hello from an empty file\n");
  expect((await alice.detail(item)).size).toBe("Hello from an empty file\n".length);

  // A new session of the same file shows the saved text.
  const second = await context.newPage();
  await openEditor(second, await alice.wopiLaunch(item));
  expect(await blockTexts(second)).toEqual(["Hello from an empty file"]);
  await context.close();
});

test("a file above the size limit opens as read-only text and is never written", async ({ browser }) => {
  // About 2 MB: above the 1 MiB limit of the Markdown profile, and below its block limit.
  const big = Array.from({ length: 7000 }, (_, i) => `Paragraph number ${String(i).padStart(5, "0")} of a very big file. `.repeat(5).trimEnd()).join("\n\n") + "\n";
  expect(big.length).toBeGreaterThan(1024 * 1024);
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("big"), big);
  const before = await alice.detail(item);

  const { context, page } = await openAs(browser, alice, item);
  await expect(page.getByTestId("refused")).toBeVisible();
  await expect(page.getByTestId("refused-message")).toContainText("too large");
  await expect(page.getByTestId("refused-text")).toContainText("Paragraph number 00000 of a very big file.");
  await expect(page.locator(".bn-editor")).toHaveCount(0);
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  await page.waitForTimeout(3000);
  await context.close();
  await pause(AFTER_CLOSE_MS);

  const after = await alice.detail(item);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.size).toBe(before.size);
  expect((await storedBytes(item)).toString("utf8")).toBe(big);
});

test("edit, save, reload", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("edit"), SOURCE);
  const { context, page } = await openAs(browser, alice, item);
  await typeAtEnd(page, "First paragraph.", " Edited.");
  // The page stays open: the host copy follows by the save schedule of the room.
  await expectStored(item, "# Title\n\nFirst paragraph. Edited.\n\nSecond paragraph.\n");
  const detail = await alice.detail(item);
  expect(detail.size).toBe("# Title\n\nFirst paragraph. Edited.\n\nSecond paragraph.\n".length);

  // The page of the editor forbids a form (form-action 'none'), so the reload is a new page with a new launch.
  await page.close();
  const reloaded = await context.newPage();
  await openEditor(reloaded, await alice.wopiLaunch(item));
  expect(await blockTexts(reloaded)).toEqual(["Title", "First paragraph. Edited.", "Second paragraph."]);
  await context.close();
});

const TEXT = "one\r\n\ttwo  \r\n\r\nthree\r\n";

test("a CRLF .txt file opens in the editor and nothing is written", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("plain", "txt"), TEXT);
  const before = await alice.detail(item);
  const bytesBefore = await storedBytes(item);
  expect(bytesBefore.toString("utf8")).toBe(TEXT);

  const { context, page, problems } = await openAs(browser, alice, item);
  await waitEditable(page);
  expect(await page.locator(".bn-block-content").count()).toBe(4);
  await expect(page.locator('[data-testid^="notice-check"]')).toHaveCount(0);
  await page.locator(".bn-block-content").first().click();
  await page.waitForTimeout(3000);
  expect(problems()).toEqual([]);
  await page.close();
  await context.close();
  await pause(AFTER_CLOSE_MS);

  const after = await alice.detail(item);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.size).toBe(before.size);
  expect((await storedBytes(item)).equals(bytesBefore)).toBe(true);
});

test("an edit of one line of a .txt file stores the exact bytes", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("plain-edit", "txt"), TEXT);
  const { context, page } = await openAs(browser, alice, item);
  await waitEditable(page);
  await page.locator(".bn-block-content").nth(3).click();
  const push = watchStoredPush(page);
  await page.keyboard.press("End");
  await page.keyboard.type(" last");
  await push.done();
  await expectStored(item, TEXT.replace("three", "three last"));
  expect((await storedBytes(item)).toString("latin1")).toBe(TEXT.replace("three", "three last"));
  await context.close();
});

test("two writers edit one .txt file and both edits are stored", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const item = await alice.upload(uniqueName("plain-two", "txt"), TEXT);
  await alice.share(item, bob, "editor");
  const a = await openAs(browser, alice, item);
  const b = await openAs(browser, bob, item);
  await waitEditable(a.page);
  await waitEditable(b.page);
  await a.page.locator(".bn-block-content").nth(0).click();
  await b.page.locator(".bn-block-content").nth(3).click();
  await a.page.keyboard.press("End");
  await b.page.keyboard.press("End");
  const pushA = watchStoredPush(a.page);
  const pushB = watchStoredPush(b.page);
  await Promise.all([a.page.keyboard.type(" Alice"), b.page.keyboard.type(" Bob")]);
  await Promise.all([pushA.done().catch(() => undefined), pushB.done().catch(() => undefined)]);
  const expected = TEXT.replace("one", "one Alice").replace("three", "three Bob");
  await expect.poll(async () => (await blockTexts(b.page))[0]).toBe("one Alice");
  await expectStored(item, expected);
  expect((await storedBytes(item)).toString("latin1")).toBe(expected);
  await Promise.all([a.context.close(), b.context.close()]);
});
