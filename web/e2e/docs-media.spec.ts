import { expect, test } from "./fixtures";
import { archiveEntries, assetEntries, assetFile, docsHostBytes, documentOfHost, documentText, mp4Bytes, parsedBlocks, pdfBytes, slash, uploadInPanel, wavBytes } from "./docsHelpers";
import { editorBlocks, editorLocator, newPage, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import { statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Page } from "@playwright/test";

// These tests need the server with the media routes, the kind of an upload, and `media-src blob:` in the page policy.

const newName = (prefix: string) => uniqueName(prefix, "docs");
const wav = { name: "tone.wav", type: "audio/wav", bytes: wavBytes(3) };
const video = { name: "clip.mp4", type: "video/mp4", bytes: mp4Bytes() };
const pdf = { name: "paper.pdf", type: "application/pdf", bytes: pdfBytes() };

async function openNew(page: Page, server: Parameters<typeof openFile>[1]) {
  await tune(page);
  const name = newName("media-new");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

type Block = { type: string; props: { url: string } };
const mediaBlocks = async (page: Page): Promise<Block[]> => ((await editorBlocks(page)) as Block[]).filter((block) => ["video", "audio", "file"].includes(block.type));

async function hostArchive(server: Parameters<typeof openFile>[1], name: string, count: number) {
  let bytes: Uint8Array = new Uint8Array();
  await expect
    .poll(async () => {
      bytes = await server.getFile(name).catch(() => new Uint8Array());
      try {
        return assetEntries(bytes).length === count;
      } catch {
        return false;
      }
    }, { timeout: 15_000 })
    .toBe(true);
  return bytes;
}

test.describe("the media blocks", () => {
  test("a writer adds an audio file, a video, and a file by the panel, and the archive keeps them with schema 1", async ({ page, server }) => {
    const name = await openNew(page, server);
    await slash(page, "audio", "Audio");
    await uploadInPanel(page, wav);
    // The uploader sees the player at once, from the local file.
    await expect(page.locator(".bn-media-block[data-kind=audio] audio")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await editorLocator(page).locator(".bn-block-content").last().click();
    await slash(page, "video", "Video");
    await uploadInPanel(page, video);
    await expect(page.locator(".bn-media-block[data-kind=video]")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await editorLocator(page).locator(".bn-block-content").last().click();
    await slash(page, "file", "File");
    await uploadInPanel(page, pdf);
    await expect(page.locator(".bn-media-block[data-kind=file] .bn-media-name")).toHaveText("paper.pdf");
    await waitServerHolds(page);
    const blocks = await mediaBlocks(page);
    expect(blocks.map((block) => block.type)).toEqual(["audio", "video", "file"]);
    for (const block of blocks) expect(block.props.url).toMatch(/^asset:[0-9a-f]{32}$/);

    const archive = await hostArchive(server, name, 3);
    expect(assetEntries(archive).map((entry) => entry.split(".").pop()).sort()).toEqual(["bin", "mp4", "wav"]);
    const json = documentOfHost(archive);
    expect((JSON.parse(new TextDecoder().decode(json)) as { schema: number }).schema).toBe(1);
    // BlockNote adds one empty paragraph after a last block that is not a paragraph. The test types each slash command in that paragraph.
    expect(parsedBlocks(json).map((block) => block.type)).toEqual(["audio", "video", "file", "paragraph"]);
    const id = blocks[2]!.props.url.slice("asset:".length);
    expect(Buffer.from(archiveEntries(archive)[`assets/${id}.bin`]!).equals(Buffer.from(pdf.bytes))).toBe(true);
  });

  test("a block of the file loads on a click, plays, and seeks; a reload, a second writer, and a reader see it; the file downloads", async ({ browser, page, server }) => {
    await tune(page);
    const name = newName("media-see");
    const tone = assetFile(wav.bytes, "wav");
    const doc = assetFile(pdf.bytes, "bin");
    const blocks = [
      { type: "audio", props: { url: `asset:${tone.id}`, name: "tone.wav" } },
      { type: "file", props: { url: `asset:${doc.id}`, name: "paper.pdf", caption: "The paper" } },
    ];
    await server.putFile(name, docsHostBytes(documentText(blocks, { schema: 1 }), { assets: [tone, doc] }));

    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/assets/")) requests.push(request.url());
    });
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect(page.locator(".bn-media-block")).toHaveCount(2);
    expect(requests, "no request at render").toEqual([]);
    await expect(page.locator(".bn-media-caption")).toHaveText("The paper");

    await page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Play" }).click();
    const audio = page.locator(".bn-media-block[data-kind=audio] audio");
    await expect(audio).toHaveCount(1);
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.readyState)).toBeGreaterThanOrEqual(1);
    expect(await audio.evaluate((el: HTMLAudioElement) => el.src.startsWith("blob:"))).toBe(true);
    await audio.evaluate((el: HTMLAudioElement) => {
      el.currentTime = 1.5;
    });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => Math.round(el.currentTime * 10))).toBe(15);
    expect(await audio.evaluate((el: HTMLAudioElement) => el.seekable.length)).toBeGreaterThan(0);

    const [download] = await Promise.all([page.waitForEvent("download"), page.locator(".bn-media-block[data-kind=file] .bn-media-button", { hasText: "Download" }).click()]);
    expect(download.suggestedFilename()).toBe("paper.pdf");

    await page.reload();
    await waitEditable(page);
    await expect(page.locator(".bn-media-block")).toHaveCount(2);

    const carol = await newPage(browser);
    await openFile(carol.page, server, "carol", name);
    await waitEditable(carol.page);
    await expect(carol.page.locator(".bn-media-block")).toHaveCount(2);

    const bob = await newPage(browser);
    await openFile(bob.page, server, "bob", name);
    await expect(editorLocator(bob.page)).toHaveAttribute("contenteditable", "false");
    await bob.page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Play" }).click();
    await expect(bob.page.locator(".bn-media-block[data-kind=audio] audio")).toHaveCount(1);
    const [bobDownload] = await Promise.all([bob.page.waitForEvent("download"), bob.page.locator(".bn-media-block[data-kind=file] .bn-media-button", { hasText: "Download" }).click()]);
    expect(bobDownload.suggestedFilename()).toBe("paper.pdf");
    await carol.context.close();
    await bob.context.close();
  });

  test("a block with an address that is not asset:<id> shows the error and sends no request", async ({ page, server }) => {
    await tune(page);
    const name = newName("media-bad");
    await server.putFile(name, docsHostBytes(documentText([{ type: "video", props: { url: "https://example.com/a.mp4", name: "a.mp4" } }], { schema: 1 }), { assets: [] }));
    const foreign: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(new URL(page.url() || "http://localhost").origin) && !request.url().startsWith("data:") && !request.url().startsWith("blob:")) foreign.push(request.url());
    });
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect(page.locator(".bn-media-error")).toHaveText("This video cannot be played here.");
    expect(foreign.filter((url) => url.includes("example.com"))).toEqual([]);
  });

  test("a file above the image limit goes up as a File body, is saved, plays after a reload, and downloads for a second user", async ({ browser, page, server }) => {
    // Two uploads and loads of 20 MiB, a save, and a reload: more than the default 45 s when two workers run.
    test.setTimeout(120_000);
    const name = await openNew(page, server);
    const path = test.info().outputPath("large.wav");
    const size = 20 * 1024 * 1024;
    // A stereo WAV of 16 bits at 44.1 kHz: about 118 seconds of silence, so the browser can play it and seek in it.
    const wavHeader = Buffer.alloc(44);
    wavHeader.write("RIFF", 0);
    wavHeader.writeUInt32LE(size - 8, 4);
    wavHeader.write("WAVEfmt ", 8);
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(2, 22);
    wavHeader.writeUInt32LE(44100, 24);
    wavHeader.writeUInt32LE(176400, 28);
    wavHeader.writeUInt16LE(4, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write("data", 36);
    wavHeader.writeUInt32LE(size - 44, 40);
    writeFileSync(path, Buffer.concat([wavHeader, Buffer.alloc(size - 44)]));
    try {
      // The server answers 411 to a body with no `Content-Length`, so one POST with the kind media and a success proves the length.
      const posts: (string | null)[] = [];
      const answers: number[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && request.url().includes("/api/assets")) posts.push(new URL(request.url()).searchParams.get("kind"));
      });
      page.on("response", (response) => {
        if (response.request().method() === "POST" && response.url().includes("/api/assets")) answers.push(response.status());
      });
      await slash(page, "audio", "Audio");
      await page.locator(".bn-panel input[type=file]").setInputFiles(path);
      await expect(page.locator(".bn-media-block[data-kind=audio] audio")).toHaveCount(1);
      await expect.poll(async () => (await mediaBlocks(page))[0]?.props.url ?? "", { timeout: 30_000 }).toMatch(/^asset:[0-9a-f]{32}$/);
      expect(posts).toEqual(["media"]);
      expect(answers).toEqual([201]);
      await waitServerHolds(page);
      const archive = await hostArchive(server, name, 1);
      expect(assetEntries(archive)[0]).toMatch(/\.wav$/);
      expect(Buffer.from(archiveEntries(archive)[assetEntries(archive)[0]!]!).length).toBe(size);

      await page.reload();
      await waitEditable(page);
      await page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Play" }).click();
      const audio = page.locator(".bn-media-block[data-kind=audio] audio");
      await expect(audio).toHaveCount(1);
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration), { timeout: 20_000 }).toBeGreaterThan(100);
      await audio.evaluate((el: HTMLAudioElement) => {
        el.currentTime = 90;
      });
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => Math.round(el.currentTime))).toBe(90);

      const bob = await newPage(browser);
      await openFile(bob.page, server, "bob", name);
      await expect(editorLocator(bob.page)).toHaveAttribute("contenteditable", "false");
      const [download] = await Promise.all([bob.page.waitForEvent("download"), bob.page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Download" }).click()]);
      expect(statSync((await download.path())!).size).toBe(size);
      await bob.context.close();
    } finally {
      unlinkSync(path);
    }
  });
});
