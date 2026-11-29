// What the editor does when Drive changes the file under it. These tests record the behaviour of the
// product with Drive v1.1.1. The summary and the options are in e2e/README.md.
import { DriveUser, replaceStoredBytes, storedText, uniqueName, wopiLock } from "./drive";
import { blockTexts, expect, expectStored, openAs, test, typeAtEnd, waitPushed } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the file is renamed in Drive while the editor is open", async ({ browser }) => {
  test.setTimeout(300_000);
  const alice = await DriveUser.login("alice");
  const name = uniqueName("rename");
  const item = await alice.upload(name, SOURCE);
  const { context, page } = await openAs(browser, alice, item);
  await expect.poll(() => wopiLock(item), { timeout: 120_000 }).not.toBe("");

  // Drive renames with a PATCH. A Celery task then moves the object to the new key. The lock does not stop it.
  const newTitle = `renamed-${name.replace(/\.md$/, "")}`;
  await alice.rename(item, newTitle);
  await expect.poll(async () => (await alice.detail(item)).filename, { timeout: 30_000 }).toBe(`${newTitle}.md`);

  // The editor keeps working. It saves to the new name, because Drive resolves the key from its database.
  await typeAtEnd(page, "First paragraph.", " After rename.");
  await waitPushed(page);
  const expected = "# Title\n\nFirst paragraph. After rename.\n\nSecond paragraph.\n";
  await expectStored({ ...item, filename: `${newTitle}.md` }, expected);
  await expect(storedText(item, name)).rejects.toThrow(/404/);
  // The page keeps the old name until the user opens the file again.
  await expect(page.getByTestId("file-name")).toHaveText(name);
  await context.close();
});

test("the stored bytes are replaced while the editor has unsaved edits (conflict, keep my version)", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("replace-keep"), SOURCE);
  const { context, page } = await openAs(browser, alice, item);
  await typeAtEnd(page, "First paragraph.", " Mine.");
  await replaceStoredBytes(item, "# Replaced\n\nBy someone else.\n");

  await expect(page.getByTestId("notice-conflict")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  // The editor writes nothing without a choice.
  await pause(3000);
  expect(await storedText(item)).toBe("# Replaced\n\nBy someone else.\n");

  await page.getByTestId("conflict-keep").click();
  await expectStored(item, "# Title\n\nFirst paragraph. Mine.\n\nSecond paragraph.\n");
  await context.close();
});

test("the stored bytes are replaced while the editor has unsaved edits (conflict, load the host version)", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("replace-reload"), SOURCE);
  const { context, page } = await openAs(browser, alice, item);
  await typeAtEnd(page, "First paragraph.", " Mine.");
  await replaceStoredBytes(item, "# Replaced\n\nBy someone else.\n");

  await expect(page.getByTestId("notice-conflict")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("conflict-reload").click();
  await expect.poll(() => blockTexts(page), { timeout: 30_000 }).toEqual(["Replaced", "By someone else."]);
  await pause(3000);
  expect(await storedText(item)).toBe("# Replaced\n\nBy someone else.\n");
  await context.close();
});

test("the item goes to the trash while the editor has unsaved edits", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(uniqueName("trash"), SOURCE);
  const { context, page } = await openAs(browser, alice, item);
  await typeAtEnd(page, "First paragraph.", " Mine.");
  await alice.trash(item);

  // Drive answers 401 to each write of a trashed item. The editor says it cannot save and offers no other action.
  await expect(page.getByTestId("notice-save-stalled")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  expect(await blockTexts(page)).toContain("First paragraph. Mine.");
  expect(await storedText(item)).toBe(SOURCE);
  await context.close();
});

test("Drive holds the WOPI lock while the editor is open and drops it after the room closes", async ({ browser }) => {
  test.setTimeout(300_000);
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const item = await alice.upload(uniqueName("lock"), SOURCE);
  await alice.share(item, bob, "editor");
  expect(await wopiLock(item)).toBe("");

  const a = await openAs(browser, alice, item);
  await expect.poll(() => wopiLock(item), { timeout: 120_000 }).toMatch(/^blocknote-wopi-/);
  const lock = await wopiLock(item);

  // A second user joins the same room. The lock stays the same.
  const b = await openAs(browser, bob, item);
  await pause(3000);
  expect(await wopiLock(item)).toBe(lock);

  // The first user leaves. The room stays open for the second user.
  await a.context.close();
  await pause(14_000);
  expect(await wopiLock(item)).toBe(lock);

  // The last user leaves. The room closes after a grace time of 10 s, saves, and unlocks.
  await b.context.close();
  await expect.poll(() => wopiLock(item), { timeout: 120_000, intervals: [2000] }).toBe("");
});
