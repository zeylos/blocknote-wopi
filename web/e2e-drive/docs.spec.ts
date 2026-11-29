import { expect as expectPage } from "@playwright/test";
import { archiveEntries, assetEntries, assetFile, docsHostBytes, documentOfHost, documentText, mp4Bytes, parsedBlocks, pasteWithFiles, pdfBytes, pngBytes, shownImages, slash, uploadInPanel } from "../e2e/docsHelpers";
import { DriveUser, storedBytes, uniqueName, wopiLock } from "./drive";
import { blockTexts, expect, openAs, test, typeAndWaitStored, waitEditable, watchStoredPush, type Session } from "./fixtures";

// The room writes the file 10 s after the last user leaves (the close grace). The wait is more than twice that.
const AFTER_CLOSE_MS = 25_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const docsName = (prefix: string) => uniqueName(prefix, "docs");
const PNG = pngBytes([20, 140, 60]);
const image = { name: "photo.png", type: "image/png", bytes: PNG };
const PNG_TWO = pngBytes([40, 60, 200]);
const imageTwo = { name: "second.png", type: "image/png", bytes: PNG_TWO };

/** Waits until the stored archive of the item holds an asset entry, and gives the archive. */
async function expectStoredArchive(item: Parameters<typeof storedBytes>[0], until: (archive: Buffer) => boolean, timeout = 75_000): Promise<Buffer> {
  let archive: Buffer = Buffer.alloc(0);
  await expect
    .poll(
      async () => {
        archive = await storedBytes(item).catch(() => Buffer.alloc(0));
        try {
          return archive.length > 0 && until(archive);
        } catch {
          return false;
        }
      },
      { timeout, intervals: [500, 1000, 2000] },
    )
    .toBe(true);
  return archive;
}

/** Waits until the room of the item ended: Drive holds no WOPI lock of the item, so the last save reached Drive and the next page loads from Drive. */
async function expectRoomEnded(item: Parameters<typeof wopiLock>[0]): Promise<void> {
  await expect.poll(async () => wopiLock(item).catch(() => "unknown"), { timeout: 60_000, intervals: [1000, 2000, 3000] }).toBe("");
}

const textsOf = (archive: Uint8Array): string => JSON.stringify(parsedBlocks(documentOfHost(archive)));

async function firstBlock(page: Session["page"]) {
  await waitEditable(page);
  await page.locator(".bn-editor .bn-block-content").first().click();
}

test("a new .docs file takes text and an image, is stored as an archive, and reloads with both", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(docsName("new"), "");
  const detail = await alice.detail(item);
  expect(detail.size).toBe(0);
  // The report of the run reads this line: the type that Drive gives to a .docs file.
  console.log(`DRIVE MIME TYPE of ${item.filename}: ${detail.mimetype}`);

  const { context, page, problems } = await openAs(browser, alice, item);
  await firstBlock(page);
  const typed = watchStoredPush(page);
  await page.keyboard.type("Hello from a docs file");
  await typed.done();

  await page.keyboard.press("Enter");
  const withImage = watchStoredPush(page);
  await slash(page, "image", "Image");
  await uploadInPanel(page, image);
  await expectPage.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
  expect((await shownImages(page))[0]!.src.startsWith("blob:")).toBe(true);
  await withImage.done();

  const archive = await expectStoredArchive(item, (bytes) => assetEntries(bytes).length === 1 && textsOf(bytes).includes("Hello from a docs file"));
  const [entry] = assetEntries(archive);
  expect(entry).toMatch(/^assets\/[0-9a-f]{32}\.png$/);
  expect(Buffer.from(archiveEntries(archive)[entry!]!).equals(Buffer.from(PNG))).toBe(true);
  expect(Object.keys(archiveEntries(archive)).sort()).toEqual([entry, "document.json", "info.json"]);
  const info = JSON.parse(new TextDecoder().decode(archiveEntries(archive)["info.json"]!)) as { format: number };
  expect(info.format).toBe(1);
  expect(textsOf(archive)).toContain(`asset:${entry!.slice("assets/".length, -".png".length)}`);
  expect((await alice.detail(item)).size).toBe(archive.length);
  expect(problems()).toEqual([]);

  // A new page shows the text and the image.
  await page.close();
  await context.close();
  const reloaded = await openAs(browser, alice, item);
  await waitEditable(reloaded.page);
  await expectPage.poll(async () => blockTexts(reloaded.page)).toContain("Hello from a docs file");
  await expectPage.poll(async () => (await shownImages(reloaded.page))[0]?.width ?? 0).toBeGreaterThan(0);
  expect(reloaded.problems()).toEqual([]);
  await reloaded.context.close();
});

test("opening a .docs file with images writes nothing: the bytes, the size, and the date stay", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const asset = assetFile(PNG, "png");
  const bytes = docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "kept" }] }, { type: "image", props: { url: `asset:${asset.id}`, name: "p.png" } }]), { assets: [asset] });
  const item = await alice.upload(docsName("noedit"), bytes);
  const before = await alice.detail(item);
  console.log(`DRIVE MIME TYPE of ${item.filename} (an archive): ${before.mimetype}`);
  const bytesBefore = await storedBytes(item);
  expect(bytesBefore.equals(Buffer.from(bytes))).toBe(true);

  const { context, page, problems } = await openAs(browser, alice, item);
  await waitEditable(page);
  await expectPage.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
  await page.locator(".bn-editor .bn-block-content").first().click();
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

test("two writers see the text and the images of each other, reload, and hold the same document, and a reader sees the images", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const carol = await DriveUser.login("carol");
  const item = await alice.upload(docsName("two"), "");
  await alice.share(item, bob, "editor");
  await alice.share(item, carol, "reader");
  const a = await openAs(browser, alice, item);
  const b = await openAs(browser, bob, item);
  await firstBlock(a.page);
  await waitEditable(b.page);

  await a.page.keyboard.type("Alice wrote this");
  await a.page.keyboard.press("Enter");
  await slash(a.page, "image", "Image");
  await uploadInPanel(a.page, image);
  await expectPage.poll(async () => (await shownImages(a.page))[0]?.width ?? 0).toBeGreaterThan(0);
  await expectPage.poll(async () => blockTexts(b.page)).toContain("Alice wrote this");
  await expectPage.poll(async () => (await shownImages(b.page))[0]?.width ?? 0).toBeGreaterThan(0);

  await b.page.locator(".bn-editor .bn-block-content").first().click();
  await b.page.keyboard.press("End");
  await b.page.keyboard.type(" and Bob added this");
  await expectPage.poll(async () => blockTexts(a.page)).toContain("Alice wrote this and Bob added this");

  // The second writer pastes an image file after the first writer's text.
  await b.page.keyboard.press("Enter");
  await pasteWithFiles(b.page, {}, [imageTwo]);
  const shownWidths = async (page: Session["page"]) => (await shownImages(page)).map((shown) => shown.width);
  await expectPage.poll(async () => (await shownWidths(b.page)).filter((width) => width > 0).length).toBe(2);
  await expectPage.poll(async () => (await shownWidths(a.page)).filter((width) => width > 0).length).toBe(2);

  const c = await openAs(browser, carol, item);
  await expectPage.poll(async () => (await shownWidths(c.page)).filter((width) => width > 0).length).toBe(2);
  await expectPage.poll(async () => blockTexts(c.page)).toContain("Alice wrote this and Bob added this");
  await expect(c.page.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
  for (const session of [a, b, c]) expect(session.problems()).toEqual([]);

  const archive = await expectStoredArchive(item, (bytes) => assetEntries(bytes).length === 2 && textsOf(bytes).includes("Bob added this"));
  expect(assetEntries(archive)).toHaveLength(2);

  // Every page closes, the room ends, and the new pages load the archive from Drive.
  const before = await blockTexts(a.page);
  await Promise.all([a.context.close(), b.context.close(), c.context.close()]);
  await expectRoomEnded(item);
  const stored = await expectStoredArchive(item, (bytes) => assetEntries(bytes).length === 2 && textsOf(bytes).includes("Bob added this"));
  expect(assetEntries(stored)).toHaveLength(2);
  const a2 = await openAs(browser, alice, item);
  const b2 = await openAs(browser, bob, item);
  const c2 = await openAs(browser, carol, item);
  await Promise.all([waitEditable(a2.page), waitEditable(b2.page)]);
  for (const session of [a2, b2, c2]) {
    await expectPage.poll(async () => (await shownWidths(session.page)).filter((width) => width > 0).length).toBe(2);
  }
  expect(await blockTexts(a2.page)).toEqual(await blockTexts(b2.page));
  expect(await blockTexts(a2.page)).toEqual(await blockTexts(c2.page));
  expect(await blockTexts(a2.page)).toEqual(before);
  await expect(c2.page.locator(".bn-editor")).toHaveAttribute("contenteditable", "false");
  for (const session of [a2, b2, c2]) expect(session.problems()).toEqual([]);
  await Promise.all([a2.context.close(), b2.context.close(), c2.context.close()]);
});

test("a reader that opens the file with no writer in the room sees the image", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const asset = assetFile(PNG, "png");
  const item = await alice.upload(docsName("solo"), docsHostBytes(documentText([{ type: "image", props: { url: `asset:${asset.id}`, name: "p.png" } }]), { assets: [asset] }));
  await alice.share(item, bob, "reader");
  const { context, page, problems } = await openAs(browser, bob, item);
  await expectPage.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
  expect(problems()).toEqual([]);
  await context.close();
});

test("a file that is not an archive, named .docs, shows the message and is never written", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(docsName("bad"), "this is not a zip archive\n");
  const before = await alice.detail(item);
  const { context, page } = await openAs(browser, alice, item);
  await expect(page.getByTestId("refused-message")).toContainText("The file is not a valid .docs archive.");
  await expect(page.getByTestId("refused-text")).toHaveCount(0);
  await expect(page.locator(".bn-editor")).toHaveCount(0);
  await page.waitForTimeout(3000);
  await context.close();
  await pause(AFTER_CLOSE_MS);
  const after = await alice.detail(item);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(after.size).toBe(before.size);
  expect((await storedBytes(item)).toString("utf8")).toBe("this is not a zip archive\n");
});

test("a pasted image file goes to the room, the stored archive holds the asset, and a new page shows it", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(docsName("paste"), "");
  const { context, page, problems } = await openAs(browser, alice, item);
  await firstBlock(page);
  const pushed = watchStoredPush(page);
  await pasteWithFiles(page, {}, [image]);
  await expectPage.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
  await pushed.done();

  const archive = await expectStoredArchive(item, (bytes) => assetEntries(bytes).length === 1 && textsOf(bytes).includes('"type":"image"'));
  const [entry] = assetEntries(archive);
  expect(entry).toMatch(/^assets\/[0-9a-f]{32}\.png$/);
  expect(Buffer.from(archiveEntries(archive)[entry!]!).equals(Buffer.from(PNG))).toBe(true);
  expect(textsOf(archive)).toContain(`asset:${entry!.slice("assets/".length, -".png".length)}`);
  expect(problems()).toEqual([]);

  await context.close();
  await expectRoomEnded(item);
  const reloaded = await openAs(browser, alice, item);
  await waitEditable(reloaded.page);
  await expectPage.poll(async () => (await shownImages(reloaded.page))[0]?.width ?? 0).toBeGreaterThan(0);
  expect(reloaded.problems()).toEqual([]);
  await reloaded.context.close();
});

test("an archive that holds images is saved again and again, and each save keeps each image and each edit", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const one = assetFile(pngBytes([200, 30, 30]), "png");
  const two = assetFile(pngBytes([30, 30, 200]), "png");
  const bytes = docsHostBytes(
    documentText([
      { type: "paragraph", content: [{ type: "text", text: "start" }] },
      { type: "image", props: { url: `asset:${one.id}`, name: "one.png" } },
      { type: "image", props: { url: `asset:${two.id}`, name: "two.png" } },
    ]),
    { assets: [one, two] },
  );
  const item = await alice.upload(docsName("again"), bytes);
  const holdsBoth = (archive: Buffer) => {
    const entries = archiveEntries(archive);
    return [one, two].every((asset) => entries[asset.entry] !== undefined && Buffer.from(entries[asset.entry]!).equals(Buffer.from(asset.bytes)));
  };

  const first = await openAs(browser, alice, item);
  await waitEditable(first.page);
  await expectPage.poll(async () => (await shownImages(first.page)).filter((shown) => shown.width > 0).length).toBe(2);
  await typeAndWaitStored(first.page, "start", " one");
  const afterOne = await expectStoredArchive(item, (archive) => textsOf(archive).includes("start one"));
  expect(assetEntries(afterOne).sort()).toEqual([one.entry, two.entry].sort());
  expect(holdsBoth(afterOne)).toBe(true);

  await typeAndWaitStored(first.page, "start one", " two");
  const afterTwo = await expectStoredArchive(item, (archive) => textsOf(archive).includes("start one two"));
  expect(holdsBoth(afterTwo)).toBe(true);
  expect(first.problems()).toEqual([]);

  // The room closes after its last user left, so the next page loads the archive from Drive.
  await first.context.close();
  await pause(AFTER_CLOSE_MS);
  const second = await openAs(browser, alice, item);
  await waitEditable(second.page);
  await expectPage.poll(async () => (await shownImages(second.page)).filter((shown) => shown.width > 0).length).toBe(2);
  await expectPage.poll(async () => blockTexts(second.page)).toContain("start one two");
  await typeAndWaitStored(second.page, "start one two", " three");
  const afterThree = await expectStoredArchive(item, (archive) => textsOf(archive).includes("start one two three"));
  expect(assetEntries(afterThree).sort()).toEqual([one.entry, two.entry].sort());
  expect(holdsBoth(afterThree)).toBe(true);
  expect(second.problems()).toEqual([]);
  await second.context.close();
});

test("a callout pasted from Docs is stored as a callout in the archive on Drive", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const item = await alice.upload(docsName("callout"), "");
  const { context, page, problems } = await openAs(browser, alice, item);
  await firstBlock(page);
  const pushed = watchStoredPush(page);
  await pasteWithFiles(
    page,
    { "text/html": '<aside role="note" data-emoji="🔥" data-background-color="red" data-text-alignment="left"><p><span aria-hidden="true" data-emoji="🔥">🔥 </span>careful</p></aside>' },
    [],
  );
  await expectPage.poll(() => page.locator('.bn-editor .bn-block-content[data-content-type="callout"]').count()).toBe(1);
  await pushed.done();
  const archive = await expectStoredArchive(item, (bytes) => textsOf(bytes).includes('"type":"callout"'));
  const stored = textsOf(archive);
  expect(stored).toContain("careful");
  expect(stored).toContain("🔥");
  expect(stored).toContain('"backgroundColor":"red"');
  expect(problems()).toEqual([]);
  await context.close();
});

test("a video above the image limit and a pasted file are stored in the archive, a new page shows them, and a reader downloads the file", async ({ browser }) => {
  const alice = await DriveUser.login("alice");
  const bob = await DriveUser.login("bob");
  const item = await alice.upload(docsName("media"), "");
  await alice.share(item, bob, "reader");
  const { context, page, problems } = await openAs(browser, alice, item);
  await firstBlock(page);
  const pushed = watchStoredPush(page);
  await pasteWithFiles(page, {}, [{ name: "paper.pdf", type: "application/pdf", bytes: pdfBytes() }]);
  await expectPage.poll(() => page.locator(".bn-media-block").count()).toBe(1);
  // The video is above the image limit (10 MiB), so it takes the large path: a body with a length, the large slot, and a save of about 20 MiB through the proxy of Drive.
  const large = Buffer.concat([Buffer.from(mp4Bytes()), Buffer.alloc(20 * 1024 * 1024, 1)]);
  // A pasted file is the last block, and BlockNote draws the trailing block as a widget: a click on it adds the empty paragraph for the slash command.
  await page.locator(".bn-trailing-block").dispatchEvent("mousedown");
  await slash(page, "video", "Video");
  await uploadInPanel(page, { name: "clip.mp4", type: "video/mp4", bytes: large });
  await expectPage.poll(() => page.locator(".bn-media-block").count()).toBe(2);
  await pushed.done();

  const archive = await expectStoredArchive(item, (bytes) => assetEntries(bytes).length === 2 && textsOf(bytes).includes('"type":"file"') && textsOf(bytes).includes('"type":"video"'));
  expect(assetEntries(archive).map((entry) => entry.split(".").pop()).sort()).toEqual(["bin", "mp4"]);
  const video = assetEntries(archive).find((entry) => entry.endsWith(".mp4"))!;
  expect(archiveEntries(archive)[video]!.length).toBe(large.length);
  expect(problems()).toEqual([]);
  await context.close();
  await expectRoomEnded(item);

  const reloaded = await openAs(browser, alice, item);
  await waitEditable(reloaded.page);
  await expectPage.poll(() => reloaded.page.locator(".bn-media-block").count()).toBe(2);
  expect(reloaded.problems()).toEqual([]);
  await reloaded.context.close();

  const reader = await openAs(browser, bob, item);
  await expectPage.poll(() => reader.page.locator(".bn-media-block").count()).toBe(2);
  const [download] = await Promise.all([reader.page.waitForEvent("download"), reader.page.locator(".bn-media-block[data-kind=file] .bn-media-button", { hasText: "Download" }).click()]);
  expect(download.suggestedFilename()).toBe("paper.pdf");
  expect(reader.problems()).toEqual([]);
  await reader.context.close();
});
