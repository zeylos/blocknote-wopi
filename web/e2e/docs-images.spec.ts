import { expect, test } from "./fixtures";
import { fakeFileId } from "../tests/helpers/server";
import {
  GIF_BYTES,
  JPEG_BYTES,
  WEBP_BYTES,
  archiveEntries,
  assetEntries,
  assetFile,
  docsHostBytes,
  documentOfHost,
  documentText,
  dropFiles,
  imageBlocks,
  parsedBlocks,
  pasteWithFiles,
  pngBytes,
  shownImages,
  slash,
  svgBytes,
  uploadInPanel,
} from "./docsHelpers";
import { editorBlocks, editorLocator, newPage, openFile, status, tune, uniqueName, waitEditable, waitServerHolds, watchForeign } from "./helpers";
import type { Page } from "@playwright/test";

const newName = (prefix: string) => uniqueName(prefix, "docs");
const png = (colour: [number, number, number] = [200, 30, 30]) => ({ name: "shot.png", type: "image/png", bytes: pngBytes(colour) });

async function watchProblems(page: Page) {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    (window as unknown as { __pwned: string[] }).__pwned = [];
  });
  const foreign = await watchForeign(page);
  return { errors, violations: () => foreign.list(), pwned: () => page.evaluate(() => (window as unknown as { __pwned: string[] }).__pwned) };
}

async function openNew(page: Page, server: Parameters<typeof openFile>[1], prefix = "img-new") {
  await tune(page);
  const name = newName(prefix);
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

/** The archive that the fake host holds, after the room wrote it. */
async function hostArchive(server: Parameters<typeof openFile>[1], name: string, until: (entries: string[]) => boolean = () => true) {
  let bytes: Uint8Array = new Uint8Array();
  await expect
    .poll(async () => {
      bytes = await server.getFile(name).catch(() => new Uint8Array());
      try {
        return bytes.length > 0 && until(assetEntries(bytes));
      } catch {
        return false;
      }
    }, { timeout: 15_000 })
    .toBe(true);
  return bytes;
}

const imageUrls = (archive: Uint8Array): string[] =>
  parsedBlocks(documentOfHost(archive))
    .filter((block) => block.type === "image")
    .map((block) => String((block.props as { url?: string }).url));

test.describe("the upload of an image", () => {
  test("by the file panel: the image shows, and the archive holds the asset once, with the bytes of the file", async ({ page, server }) => {
    const problems = await watchProblems(page);
    const name = await openNew(page, server);
    await slash(page, "image", "Image");
    // The panel offers the upload tab only: no tab to embed an address.
    await expect(page.locator(".bn-panel .bn-tab-panel")).toBeVisible();
    await expect(page.locator(".bn-panel [role=tab]")).toHaveCount(1);
    await expect(page.locator('.bn-panel [data-test="embed-input"]')).toHaveCount(0);
    const file = png();
    await uploadInPanel(page, file);
    await expect.poll(async () => (await shownImages(page)).length).toBe(1);
    const [shown] = await shownImages(page);
    expect(shown!.src.startsWith("blob:")).toBe(true);
    await expect.poll(async () => (await shownImages(page))[0]!.width).toBeGreaterThan(0);
    const [block] = await imageBlocks(page);
    expect(block!.props.url).toMatch(/^asset:[0-9a-f]{32}$/);
    expect(block!.props.name).toBe("shot.png");
    await waitServerHolds(page);
    const id = block!.props.url.slice("asset:".length);
    const archive = await hostArchive(server, name, (entries) => entries.length === 1);
    expect(assetEntries(archive)).toEqual([`assets/${id}.png`]);
    expect(Buffer.from(archiveEntries(archive)[`assets/${id}.png`]!).equals(Buffer.from(file.bytes))).toBe(true);
    expect(imageUrls(archive)).toEqual([`asset:${id}`]);

    // A second image with the same bytes: two blocks, one entry.
    await page.keyboard.press("Escape");
    await editorLocator(page).locator(".bn-block-content").last().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await slash(page, "image", "Image");
    await uploadInPanel(page, file);
    await expect.poll(async () => (await shownImages(page)).length).toBe(2);
    await waitServerHolds(page);
    await expect.poll(async () => imageUrls(await server.getFile(name)).length).toBe(2);
    const second = await server.getFile(name);
    expect(assetEntries(second)).toEqual([`assets/${id}.png`]);
    expect(imageUrls(second)).toEqual([`asset:${id}`, `asset:${id}`]);
    expect(await problems.violations(), "policy violations and foreign requests").toEqual([]);
    expect(problems.errors, "console errors").toEqual([]);
  });

  test("by the paste of an image file", async ({ page, server }) => {
    const problems = await watchProblems(page);
    const name = await openNew(page, server);
    const file = png([10, 120, 30]);
    await pasteWithFiles(page, {}, [file]);
    await expect.poll(async () => (await shownImages(page)).length).toBe(1);
    await expect.poll(async () => (await shownImages(page))[0]!.width).toBeGreaterThan(0);
    expect((await shownImages(page))[0]!.src.startsWith("blob:")).toBe(true);
    await waitServerHolds(page);
    const [block] = await imageBlocks(page);
    const id = block!.props.url.slice("asset:".length);
    const archive = await hostArchive(server, name, (entries) => entries.length === 1);
    expect(Buffer.from(archiveEntries(archive)[`assets/${id}.png`]!).equals(Buffer.from(file.bytes))).toBe(true);
    expect(await problems.violations()).toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("by the drop of an image file", async ({ page, server }) => {
    const problems = await watchProblems(page);
    const name = await openNew(page, server);
    await page.keyboard.type("anchor");
    const file = png([30, 30, 200]);
    await dropFiles(page, [file], 0);
    await expect.poll(async () => (await shownImages(page)).length).toBe(1);
    await expect.poll(async () => (await shownImages(page))[0]!.width).toBeGreaterThan(0);
    await waitServerHolds(page);
    const [block] = await imageBlocks(page);
    const id = block!.props.url.slice("asset:".length);
    const archive = await hostArchive(server, name, (entries) => entries.length === 1);
    expect(Buffer.from(archiveEntries(archive)[`assets/${id}.png`]!).equals(Buffer.from(file.bytes))).toBe(true);
    expect(await problems.violations()).toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("a pasted file with the right type name and other bytes is a file block, and an image above the limit inserts nothing", async ({ page, server }) => {
    const problems = await watchProblems(page);
    await openNew(page, server);
    await page.keyboard.type("anchor");
    await pasteWithFiles(page, {}, [{ name: "fake.png", type: "image/png", bytes: new TextEncoder().encode("<html>not an image</html>") }]);
    await expect.poll(async () => ((await editorBlocks(page)) as { type: string; props: { url?: string } }[]).filter((b) => b.type === "file" && /^asset:/.test(b.props.url ?? "")).length).toBe(1);
    const before = JSON.stringify(await editorBlocks(page));
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(pngBytes());
    await pasteWithFiles(page, {}, [{ name: "big.png", type: "image/png", bytes: big }]);
    await expect(page.getByTestId("notice-image-image-too-large")).toBeVisible();
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
    expect(problems.errors).toEqual([]);
  });

  test("each of the four raster types uploads and shows, and an SVG is refused with the notice", async ({ page, server }) => {
    const problems = await watchProblems(page);
    const name = await openNew(page, server);
    const files = [
      { name: "a.png", type: "image/png", bytes: pngBytes([1, 2, 3]) },
      { name: "a.jpg", type: "image/jpeg", bytes: JPEG_BYTES },
      { name: "a.gif", type: "image/gif", bytes: GIF_BYTES },
      { name: "a.webp", type: "image/webp", bytes: WEBP_BYTES },
    ];
    for (const [index, file] of files.entries()) {
      await pasteWithFiles(page, {}, [file]);
      await expect.poll(async () => (await shownImages(page)).length, { message: file.name }).toBe(index + 1);
    }
    await pasteWithFiles(page, {}, [{ name: "a.svg", type: "image/svg+xml", bytes: svgBytes() }]);
    await expect(page.getByTestId("notice-image-image-svg")).toBeVisible();
    await expect.poll(async () => (await shownImages(page)).every((image) => image.width > 0)).toBe(true);
    expect((await shownImages(page)).length).toBe(4);
    await waitServerHolds(page);
    const archive = await hostArchive(server, name, (entries) => entries.length === 4);
    expect(assetEntries(archive).map((entry) => entry.split(".").pop()).sort()).toEqual(["gif", "jpg", "png", "webp"]);
    expect(problems.errors).toEqual([]);
    expect(await problems.violations()).toEqual([]);
  });
});

test.describe("an image that the document holds", () => {
  const png1 = assetFile(pngBytes([9, 99, 199]), "png");

  function hostWithImage(extra: unknown[] = []) {
    const blocks = [{ type: "paragraph", content: [{ type: "text", text: "intro" }] }, { type: "image", props: { url: `asset:${png1.id}`, name: "one.png" } }, ...extra];
    return docsHostBytes(documentText(blocks), { assets: [png1] });
  }

  test("shows in the editor, and a reload, a second writer, and a reader see it", async ({ browser, page, server }) => {
    await tune(page);
    const name = newName("img-see");
    await server.putFile(name, hostWithImage());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    await page.reload();
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);

    const carol = await newPage(browser);
    await openFile(carol.page, server, "carol", name);
    await waitEditable(carol.page);
    await expect.poll(async () => (await shownImages(carol.page))[0]?.width ?? 0).toBeGreaterThan(0);

    const bob = await newPage(browser);
    await openFile(bob.page, server, "bob", name);
    await expect.poll(async () => (await shownImages(bob.page))[0]?.width ?? 0).toBeGreaterThan(0);
    expect((await shownImages(bob.page))[0]!.src.startsWith("blob:")).toBe(true);
    await expect(editorLocator(bob.page)).toHaveAttribute("contenteditable", "false");
    await carol.context.close();
    await bob.context.close();
  });

  test("a reader that opens the file with no writer in the room sees the image", async ({ browser, server }) => {
    const name = newName("img-solo");
    await server.putFile(name, hostWithImage());
    const bob = await newPage(browser);
    await openFile(bob.page, server, "bob", name);
    await expect.poll(async () => (await shownImages(bob.page))[0]?.width ?? 0).toBeGreaterThan(0);
    expect((await status(bob.page)).state).toBe("solo");
    await bob.context.close();
  });

  test("each element of the document of another user shows the same image in the room: two pages, one fetch each, and one object address for two blocks", async ({ page, server }) => {
    await tune(page);
    const name = newName("img-cache");
    const twice = docsHostBytes(
      documentText([
        { type: "image", props: { url: `asset:${png1.id}` } },
        { type: "image", props: { url: `asset:${png1.id}` } },
      ]),
      { assets: [png1] },
    );
    await server.putFile(name, twice);
    const fetches: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/assets/")) fetches.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page)).length).toBe(2);
    await expect.poll(async () => (await shownImages(page)).every((image) => image.width > 0)).toBe(true);
    const shown = await shownImages(page);
    expect(shown[0]!.src).toBe(shown[1]!.src);
    expect(fetches).toEqual([`GET /api/assets/${png1.id}`]);
  });

  test("deleting the image block drops the asset entry at the next save, and undo brings the image and the entry back", async ({ page, server }) => {
    await tune(page);
    const name = newName("img-undo");
    await server.putFile(name, hostWithImage());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("!");
    await waitServerHolds(page);
    expect(assetEntries(await hostArchive(server, name, (entries) => entries.length === 1))).toEqual([`assets/${png1.id}.png`]);

    const imageId = (await imageBlocks(page)).length === 1 ? ((await editorBlocks(page)) as { id: string; type: string }[]).find((b) => b.type === "image")!.id : "";
    await page.evaluate((id) => window.__blocknoteWopi!.editor!.removeBlocks([id]), imageId);
    await expect.poll(async () => (await shownImages(page)).length).toBe(0);
    await expect.poll(async () => assetEntries(await server.getFile(name)), { timeout: 15_000 }).toEqual([]);
    expect(imageUrls(await server.getFile(name))).toEqual([]);

    await page.evaluate(() => window.__blocknoteWopi!.editor!.undo());
    await expect.poll(async () => (await shownImages(page)).length).toBe(1);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    await expect.poll(async () => assetEntries(await server.getFile(name)), { timeout: 15_000 }).toEqual([`assets/${png1.id}.png`]);
    expect(imageUrls(await server.getFile(name))).toEqual([`asset:${png1.id}`]);
  });

  test("an address on another server, a data address, and a missing asset show the missing image and make no request", async ({ page, server }) => {
    const problems = await watchProblems(page);
    await tune(page);
    const name = newName("img-foreign");
    const urls = ["https://evil.example/a.png", "http://127.0.0.1:1/internal", "data:image/png;base64,AAAA", `asset:${"a".repeat(32)}`, `ASSET:${png1.id}`, "//evil.example/x.png", "/api/file"];
    const blocks = [...urls.map((url, index) => ({ type: "image", props: { url, name: `n${index}` } })), { type: "image", props: { url: `asset:${png1.id}`, name: "good" } }];
    await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [png1] }));
    const before = await server.fakeState(name);
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page)).length).toBe(urls.length + 1);
    await expect.poll(async () => (await shownImages(page)).filter((image) => image.missing).length).toBe(urls.length);
    const shown = await shownImages(page);
    for (const [index, image] of shown.slice(0, urls.length).entries()) {
      expect(image.src.startsWith("data:image/svg+xml,"), `src of image ${index}`).toBe(true);
      expect(image.alt).toBe(`Missing image: n${index}`);
    }
    await expect.poll(async () => (await shownImages(page))[urls.length]!.width).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    // The only 404 is the asset that the archive lacks. No request goes to another server, and the page policy blocks none.
    expect(await problems.violations(), "foreign requests and policy violations").toEqual([]);
    expect(problems.errors.filter((error) => !/status of 404/.test(error))).toEqual([]);
    // The page changes nothing: the file keeps the addresses as they are.
    expect((await status(page)).localUpdates).toBe(0);
    expect((await server.fakeState(name)).hash).toBe(before.hash);
    expect((await server.fakeState(name)).putCount).toBe(0);
  });

  test("no edit, no write: an archive with images is not written at the open, and one edit keeps each image", async ({ page, server }) => {
    await tune(page);
    const name = newName("img-noedit");
    const png2 = assetFile(pngBytes([50, 60, 70]), "png");
    const gif = assetFile(GIF_BYTES, "gif");
    const blocks = [
      { type: "paragraph", content: [{ type: "text", text: "text" }] },
      { type: "image", props: { url: `asset:${png1.id}`, name: "a" } },
      { type: "image", props: { url: `asset:${png2.id}`, name: "b" } },
      { type: "image", props: { url: `asset:${gif.id}`, name: "c" } },
    ];
    const bytes = docsHostBytes(documentText(blocks), { assets: [png1, png2, gif] });
    await server.putFile(name, bytes);
    const before = await server.fakeState(name);
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page)).filter((image) => image.width > 0).length).toBe(3);
    await page.waitForTimeout(1500);
    const st = await status(page);
    expect(st.localUpdates).toBe(0);
    expect(st.unsaved).toBe(false);
    expect((await server.relayInfo(fakeFileId(name)))?.edited).toBe(false);
    let after = await server.fakeState(name);
    expect(after.putCount).toBe(0);
    expect(after.hash).toBe(before.hash);
    expect(Buffer.from(await server.getFile(name)).equals(bytes)).toBe(true);

    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" more");
    await waitServerHolds(page);
    const archive = await hostArchive(server, name, (entries) => entries.length === 3);
    after = await server.fakeState(name);
    expect(after.putCount).toBeGreaterThan(0);
    expect(assetEntries(archive).sort()).toEqual([png1.entry, png2.entry, gif.entry].sort());
    for (const asset of [png1, png2, gif]) expect(Buffer.from(archiveEntries(archive)[asset.entry]!).equals(Buffer.from(asset.bytes))).toBe(true);
    expect(imageUrls(archive)).toEqual([`asset:${png1.id}`, `asset:${png2.id}`, `asset:${gif.id}`]);
    expect(JSON.stringify(parsedBlocks(documentOfHost(archive))[0])).toContain("text more");
  });
});
