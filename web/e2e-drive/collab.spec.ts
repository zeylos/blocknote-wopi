import { DriveUser, HttpError, uniqueName } from "./drive";
import { blockTexts, expect, expectStored, openAs, submitLaunch, test, typeAtEnd } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";

test("two writers edit at the same time and both edits are stored", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const item = await alice.upload(uniqueName("collab"), SOURCE);
  await alice.share(item, bob, "editor");

  const a = await openAs(browser, alice, item);
  const b = await openAs(browser, bob, item);
  await Promise.all([typeAtEnd(a.page, "First paragraph.", " Alice."), typeAtEnd(b.page, "Second paragraph.", " Bob.")]);

  const expected = ["Title", "First paragraph. Alice.", "Second paragraph. Bob."];
  await expect.poll(() => blockTexts(a.page)).toEqual(expected);
  await expect.poll(() => blockTexts(b.page)).toEqual(expected);
  await expectStored(item, "# Title\n\nFirst paragraph. Alice.\n\nSecond paragraph. Bob.\n");
  await Promise.all([a.context.close(), b.context.close()]);
});

test("a reader sees the document and the live edits and cannot edit", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const carol = await DriveUser.login("carol");
  const item = await alice.upload(uniqueName("reader"), SOURCE);
  await alice.share(item, carol, "reader");

  const a = await openAs(browser, alice, item);
  const c = await openAs(browser, carol, item);
  await expect(c.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  await expect(c.page.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
  expect(await blockTexts(c.page)).toEqual(["Title", "First paragraph.", "Second paragraph."]);

  await typeAtEnd(a.page, "First paragraph.", " Live.");
  await expect.poll(() => blockTexts(c.page)).toEqual(["Title", "First paragraph. Live.", "Second paragraph."]);

  // The reader types into the page. Nothing changes, here or for the writer.
  await c.page.locator(".bn-block-content", { hasText: "Second paragraph." }).click();
  await c.page.keyboard.type("Intruder");
  await c.page.waitForTimeout(1500);
  expect(await blockTexts(c.page)).toEqual(["Title", "First paragraph. Live.", "Second paragraph."]);
  expect(await blockTexts(a.page)).toEqual(["Title", "First paragraph. Live.", "Second paragraph."]);

  await expectStored(item, "# Title\n\nFirst paragraph. Live.\n\nSecond paragraph.\n");
  await Promise.all([a.context.close(), c.context.close()]);
});

test("a reader alone sees the stored text as read-only", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const carol = await DriveUser.login("carol");
  const item = await alice.upload(uniqueName("reader-solo"), SOURCE);
  await alice.share(item, carol, "reader");
  const c = await openAs(browser, carol, item);
  await expect(c.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  expect(await blockTexts(c.page)).toEqual(["Title", "First paragraph.", "Second paragraph."]);
  await c.context.close();
});

test("a user with no access cannot open the file", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const dave = await DriveUser.login("dave");
  const item = await alice.upload(uniqueName("private"), SOURCE);

  const error = await dave.wopiLaunch(item).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HttpError);
  expect([403, 404]).toContain((error as HttpError).status);

  // A launch with a made-up token shows no document.
  const context = await browser.newContext();
  const page = await context.newPage();
  await submitLaunch(page, { ...(await alice.wopiLaunch(item)), accessToken: "not-a-token" });
  await expect(page.locator("body")).toContainText("rejected");
  await expect(page.locator(".bn-editor")).toHaveCount(0);
  await context.close();
});
