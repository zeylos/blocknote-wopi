import { randomBytes } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { startServer, fakeFileId, type RunningServer } from "../tests/helpers/server";
import { FAST_SAVE, expect, test } from "./fixtures";
import { assetEntries, assetFile, docsHostBytes, documentOfHost, documentText, imageBlocks, parsedBlocks, pasteWithFiles, pngBytes, shownImages, waitForHostDocument } from "./docsHelpers";
import { blockTexts, caretAtEnd, editorLocator, newPage, openFile, status, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import type { Browser, Page } from "@playwright/test";

const newName = (prefix: string) => uniqueName(prefix, "docs");

/** A PNG with random pixels and no compression, so that two calls give two different files and the size follows the pixel count. */
function makeNoise(width: number, height: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(strToU8(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array((1 + width * 3) * height);
  raw.set(randomBytes(raw.length));
  for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0;
  // zlib stream with stored blocks
  const blocks: number[] = [0x78, 0x01];
  for (let at = 0; at < raw.length; at += 65535) {
    const part = raw.subarray(at, Math.min(raw.length, at + 65535));
    const last = at + part.length >= raw.length ? 1 : 0;
    blocks.push(last, part.length & 0xff, part.length >> 8, ~part.length & 0xff, (~part.length >> 8) & 0xff, ...part);
  }
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  blocks.push((b >> 8) & 0xff, b & 0xff, (a >> 8) & 0xff, a & 0xff);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", Uint8Array.from(blocks)), chunk("IEND", new Uint8Array())]);
}

const LIMITED_ENV = {
  BLOCKNOTE_WOPI_MAX_DOCUMENT_BYTES: "6000",
  BLOCKNOTE_WOPI_MAX_DOCS_BYTES: "20000",
  BLOCKNOTE_WOPI_MAX_IMAGE_BYTES: "4000",
};

async function withServer<T>(env: Record<string, string>, run: (server: RunningServer) => Promise<T>): Promise<T> {
  const server = await startServer({ webdist: true, save: FAST_SAVE, env });
  try {
    return await run(server);
  } finally {
    await server.stop();
  }
}

const noRequestOf = async (page: Page, method: string, pattern: RegExp, ms = 2500) => {
  let count = 0;
  page.on("request", (request) => {
    if (request.method() === method && pattern.test(request.url())) count++;
  });
  await page.waitForTimeout(ms);
  return count;
};

test.describe("a file that the server refuses", () => {
  const zipNoDocument = Buffer.from(zipSync({ "info.json": strToU8(JSON.stringify({ format: 1, schema: 1 })) }));
  const cases: { label: string; bytes: Uint8Array; en: string; fr: string }[] = [
    { label: "bytes that are not an archive", bytes: strToU8("this is not a zip file at all"), en: "The file is not a valid .docs archive.", fr: "n'est pas une archive .docs valide" },
    { label: "an archive with no document.json", bytes: zipNoDocument, en: "The file is not a valid .docs archive.", fr: "n'est pas une archive .docs valide" },
    { label: "an archive whose document.json is not JSON", bytes: docsHostBytes("not json at all"), en: "The file is not a valid .docs archive.", fr: "n'est pas une archive .docs valide" },
    { label: "an archive with the format 2", bytes: docsHostBytes(documentText([]), { info: { format: 2, schema: 1 } }), en: "The file was made by a newer version of the editor.", fr: "version plus récente de l'éditeur" },
  ];

  for (const c of cases) {
    test(`${c.label}: one message in English and one in French, no text of the file, and the host bytes never change`, async ({ browser, server }) => {
      const name = newName("docs-bad");
      await server.putFile(name, c.bytes);
      const before = await server.fakeState(name);
      for (const [locale, wanted] of [["en-GB", c.en], ["fr-FR", c.fr]] as const) {
        const context = await browser.newContext({ locale });
        await tune(context);
        const page = await context.newPage();
        await openFile(page, server, "alice", name);
        await expect(page.getByTestId("refused-message")).toContainText(wanted);
        await expect(page.getByTestId("refused-message")).toContainText(locale === "en-GB" ? "The editor cannot open this file." : "L'éditeur ne peut pas ouvrir ce fichier.");
        await expect(page.getByTestId("refused-text")).toHaveCount(0);
        await expect(page.locator(".bn-editor")).toHaveCount(0);
        await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
        await page.waitForTimeout(800);
        expect((await status(page)).localUpdates).toBe(0);
        await context.close();
      }
      // A reader gets the same message.
      const bob = await newPage(browser);
      await openFile(bob.page, server, "bob", name);
      await expect(bob.page.getByTestId("refused-message")).toContainText(c.en);
      await expect(bob.page.getByTestId("refused-text")).toHaveCount(0);
      await bob.context.close();
      const after = await server.fakeState(name);
      expect(after.putCount).toBe(0);
      expect(after.hash).toBe(before.hash);
      expect((await server.relayInfo(fakeFileId(name)))?.edited ?? false).toBe(false);
    });
  }

  test("an archive above the limit of the server shows the message about the size and is never written", async ({ browser }) => {
    await withServer({ BLOCKNOTE_WOPI_MAX_DOCUMENT_BYTES: "6000", BLOCKNOTE_WOPI_MAX_DOCS_BYTES: "20000", BLOCKNOTE_WOPI_MAX_IMAGE_BYTES: "4000" }, async (server) => {
      const name = newName("docs-big");
      const big = assetFile(makeNoise(2400, 4), "png");
      expect(big.bytes.length).toBeGreaterThan(20000);
      await server.putFile(name, docsHostBytes(documentText([{ type: "image", props: { url: `asset:${big.id}` } }]), { assets: [big] }));
      const before = await server.fakeState(name);
      for (const [locale, wanted] of [["en-GB", "The document and its images are too large for the editor."], ["fr-FR", "trop grands pour l'éditeur"]] as const) {
        const context = await browser.newContext({ locale });
        await tune(context);
        const page = await context.newPage();
        await openFile(page, server, "alice", name);
        await expect(page.getByTestId("refused-message")).toContainText(wanted);
        await expect(page.getByTestId("refused-text")).toHaveCount(0);
        await context.close();
      }
      const after = await server.fakeState(name);
      expect(after.putCount).toBe(0);
      expect(after.hash).toBe(before.hash);
    });
  });

  test("a 409 with the code editor-mismatch on the load shows the reload message and seeds nothing", async ({ page, server }) => {
    await tune(page);
    const name = newName("docs-mismatch");
    await server.putFile(name, new Uint8Array());
    await page.route(/\/api\/file(\?|$)/, (route) =>
      route.request().method() === "GET" ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "editor-mismatch", message: "m" }) }) : route.continue(),
    );
    await page.goto(server.launchUrl("alice", name));
    await expect(page.getByTestId("refused-message")).toContainText("The file type changed. Open the file again.");
    await expect(page.locator(".bn-editor")).toHaveCount(0);
    expect((await server.fakeState(name)).putCount).toBe(0);
  });
});

test.describe("a refused push", () => {
  async function pushRefused(page: Page, server: RunningServer, status: number, code: string) {
    await tune(page);
    const name = newName("docs-push");
    await server.putFile(name, new Uint8Array());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await page.route(/\/api\/file\?/, (route) =>
      route.request().method() === "PUT" ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ code, message: "m" }) }) : route.continue(),
    );
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("hello");
  }

  test("a 422 stops the push, shows the not saved notice, and never pushes again", async ({ page, server }) => {
    await pushRefused(page, server, 422, "docs-invalid");
    await expect(page.getByTestId("notice-push-invalid")).toContainText("The server refused the document");
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
    expect(await noRequestOf(page, "PUT", /\/api\/file\?/, 3000)).toBe(0);
    await page.keyboard.type(" more");
    expect(await noRequestOf(page, "PUT", /\/api\/file\?/, 3000)).toBe(0);
  });

  test("a 413 with the code file-too-large gives the text about the document and its files", async ({ page, server }) => {
    await pushRefused(page, server, 413, "file-too-large");
    await expect(page.getByTestId("notice-file-too-large")).toHaveText("The document and its files are too large to save. Remove a file.");
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
  });

  test("a 409 with the code editor-mismatch shows the reload notice, and it is not the wait for a reset", async ({ page, server }) => {
    await pushRefused(page, server, 409, "editor-mismatch");
    await expect(page.getByTestId("notice-editor-mismatch")).toContainText("The file type changed. Open the file again.");
    await expect(page.getByTestId("notice-editor-mismatch").getByRole("button", { name: "Copy my version" })).toBeVisible();
    await expect(page.getByTestId("notice-push-blocked")).toHaveCount(0);
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
    expect(await noRequestOf(page, "PUT", /\/api\/file\?/, 3000)).toBe(0);
  });

  test("a 409 with no code keeps the wait for a reset", async ({ page, server }) => {
    await tune(page);
    const name = newName("docs-stale");
    await server.putFile(name, new Uint8Array());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await page.route(/\/api\/file\?/, (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 409, body: "stale" }) : route.continue()));
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.type("hello");
    await expect(page.getByTestId("notice-push-blocked")).toBeVisible();
    await expect(page.getByTestId("notice-editor-mismatch")).toHaveCount(0);
  });
});

test.describe("the limits of the server", () => {
  async function openLimited(browser: Browser, server: RunningServer) {
    const name = newName("docs-limits");
    await server.putFile(name, new Uint8Array());
    const { context, page } = await newPage(browser);
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await editorLocator(page).locator(".bn-block-content").first().click();
    return { context, page, name };
  }

  test("an image above the limit of the server gets the notice and leaves no block; a second image budget error gives its own notice; a document above the budget stops the push", async ({ browser }) => {
    await withServer(LIMITED_ENV, async (server) => {
      const { context, page, name } = await openLimited(browser, server);
      await pasteWithFiles(page, {}, [{ name: "big.png", type: "image/png", bytes: makeNoise(400, 4) }]);
      await expect(page.getByTestId("notice-image-image-too-large")).toBeVisible();
      await expect.poll(async () => (await imageBlocks(page)).length).toBe(0);
      await page.getByTestId("image-close").click();

      for (let i = 0; i < 4; i++) {
        await pasteWithFiles(page, {}, [{ name: `n${i}.png`, type: "image/png", bytes: makeNoise(300, 4) }]);
        await expect.poll(async () => (await shownImages(page)).length, { message: `image ${i}` }).toBe(i + 1);
      }
      await pasteWithFiles(page, {}, [{ name: "last.png", type: "image/png", bytes: makeNoise(300, 4) }]);
      await expect(page.getByTestId("notice-image-file-too-large")).toBeVisible();
      await expect.poll(async () => (await imageBlocks(page)).length).toBe(4);
      await page.getByTestId("image-close").click();

      await editorLocator(page).locator(".bn-block-content").last().click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.insertText("w".repeat(5400));
      await expect(page.getByTestId("notice-file-too-large")).toHaveText("The document and its files are too large to save. Remove a file.", { timeout: 20_000 });
      await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
      void name;
      await context.close();
    });
  });
});

test.describe("a conflict on a .docs file", () => {
  const imageA = assetFile(pngBytes([200, 0, 0]), "png");
  const imageB = assetFile(pngBytes([0, 0, 200]), "png");
  const mine = () => docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "base" }] }, { type: "image", props: { url: `asset:${imageA.id}`, name: "a.png" } }]), { assets: [imageA] });
  const foreign = () => docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "foreign" }] }, { type: "image", props: { url: `asset:${imageB.id}`, name: "b.png" } }]), { assets: [imageB] });

  async function conflict(page: Page, server: RunningServer) {
    await tune(page);
    const name = newName("docs-conflict");
    await server.putFile(name, mine());
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    await caretAtEnd(page, "base");
    await page.keyboard.type(" one");
    await waitServerHolds(page);
    await waitForHostDocument(server, name, (json) => json.includes("base one"));
    await server.putFile(name, foreign());
    await server.takeForeignLock(await server.launch("carol", { file: name }));
    await caretAtEnd(page, "base one");
    await page.keyboard.type(" two");
    await expect(page.getByTestId("notice-conflict")).toBeVisible();
    return name;
  }

  test("keep my version writes an archive with the text and the images of the page", async ({ page, server }) => {
    const name = await conflict(page, server);
    await page.getByTestId("conflict-keep").click();
    await expect(page.getByTestId("notice-conflict")).toHaveCount(0);
    const { archive } = await waitForHostDocument(server, name, (json) => json.includes("base one two"), 15_000);
    expect(assetEntries(archive)).toEqual([imageA.entry]);
    expect(JSON.stringify(parsedBlocks(documentOfHost(archive)))).toContain(`asset:${imageA.id}`);
    expect(JSON.stringify(parsedBlocks(documentOfHost(archive)))).not.toContain("foreign");
  });

  test("load the host version shows the text and the image of the other archive", async ({ page, server }) => {
    const name = await conflict(page, server);
    await page.getByTestId("conflict-reload").click();
    await expect(page.getByTestId("notice-conflict")).toHaveCount(0);
    await expect.poll(() => blockTexts(page)).toContain("foreign");
    await expect.poll(async () => (await imageBlocks(page)).map((block) => block.props.url)).toEqual([`asset:${imageB.id}`]);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    expect(assetEntries(await server.getFile(name))).toEqual([imageB.entry]);
  });
});
