import { expect, test } from "./fixtures";
import { archiveEntries, assetEntries, assetFile, docsHostBytes, documentOfHost, documentText, dropFiles, mp4Bytes, parsedBlocks, pasteWithFiles, pdfBytes, pngBytes, waitForHostArchive, wavBytes } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";
import type { Page } from "@playwright/test";

const newName = (prefix: string) => uniqueName(prefix, "docs");
const png = { name: "shot.png", type: "image/png", bytes: pngBytes([20, 120, 220]) };
const wav = { name: "tone.wav", type: "audio/wav", bytes: wavBytes(1) };
const pdf = { name: "paper.pdf", type: "application/pdf", bytes: pdfBytes() };

async function openNew(page: Page, server: Parameters<typeof openFile>[1], prefix = "drop-new") {
  await tune(page);
  const name = newName(prefix);
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await page.keyboard.type("anchor");
  return name;
}

type Block = { type: string; props: { url: string; name: string } };
const fileBlocks = async (page: Page): Promise<Block[]> => ((await editorBlocks(page)) as Block[]).filter((block) => ["image", "video", "audio", "file"].includes(block.type));

test.describe("a drop and a paste of files in a docs file", () => {
  test("a PDF drop gives exactly one file block with an asset address, and BlockNote makes no block of its own", async ({ page, server }) => {
    const name = await openNew(page, server);
    const before = (await editorBlocks(page)).length;
    expect((await dropFiles(page, [pdf], 0)).prevented).toBe(true);
    await expect.poll(async () => (await fileBlocks(page)).length).toBe(1);
    await page.waitForTimeout(500);
    const blocks = await fileBlocks(page);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe("file");
    expect(blocks[0]!.props.url).toMatch(/^asset:[0-9a-f]{32}$/);
    expect(blocks[0]!.props.name).toBe("paper.pdf");
    expect((await editorBlocks(page)).length).toBe(before + 1);
    await expect(page.locator('[data-testid^="notice-image-"]')).toHaveCount(0);
    await waitServerHolds(page);
    const archive = await waitForHostArchive(server, name, (bytes) => assetEntries(bytes).length === 1);
    expect(Buffer.from(archiveEntries(archive)[`assets/${blocks[0]!.props.url.slice(6)}.bin`] as Uint8Array).equals(Buffer.from(pdf.bytes))).toBe(true);
  });

  test("a mixed drop of an image, a WAV file, and a PDF gives an image, an audio, and a file block in the order of the files", async ({ page, server }) => {
    const name = await openNew(page, server);
    await dropFiles(page, [png, wav, pdf], 0);
    await expect.poll(async () => (await fileBlocks(page)).filter((block) => /^asset:[0-9a-f]{32}$/.test(block.props.url)).length).toBe(3);
    const blocks = await fileBlocks(page);
    expect(blocks.map((block) => block.type)).toEqual(["image", "audio", "file"]);
    await waitServerHolds(page);
    const archive = await waitForHostArchive(server, name, (bytes) => assetEntries(bytes).length === 3);
    expect(assetEntries(archive).map((entry) => entry.split(".").pop()).sort()).toEqual(["bin", "png", "wav"]);
    const saved = parsedBlocks(documentOfHost(archive)).filter((block) => ["image", "audio", "file"].includes(String(block.type)));
    expect(saved.map((block) => block.type)).toEqual(["image", "audio", "file"]);
  });

  test("a pasted video file with a wrong type name and a pasted file with an image name become a video block and a file block", async ({ page, server }) => {
    await openNew(page, server);
    await pasteWithFiles(page, {}, [
      { name: "clip.bin", type: "application/octet-stream", bytes: mp4Bytes() },
      { name: "fake.png", type: "image/png", bytes: new TextEncoder().encode("<html>not an image</html>") },
    ]);
    await expect.poll(async () => (await fileBlocks(page)).length).toBe(2);
    expect((await fileBlocks(page)).map((block) => block.type)).toEqual(["video", "file"]);
  });

  test("21 files give 20 blocks and the notice", async ({ page, server }) => {
    await openNew(page, server);
    const files = Array.from({ length: 21 }, (_, index) => ({ name: `f${index}.bin`, type: "application/octet-stream", bytes: new TextEncoder().encode(`file number ${index}`) }));
    await dropFiles(page, files, 0);
    await expect(page.getByTestId("notice-image-dropped")).toBeVisible();
    await expect.poll(async () => (await fileBlocks(page)).length, { timeout: 30_000 }).toBe(20);
  });

  test("files above the room of the store are refused before the first upload", async ({ page, server }) => {
    await openNew(page, server);
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/api/assets")) posts.push(request.url());
    });
    const before = JSON.stringify(await editorBlocks(page));
    // Three files of 40 MiB are each under the limit of one file, and together above the budget of the store.
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      for (let i = 0; i < 3; i++) transfer.items.add(new File([new Uint8Array(40 * 1024 * 1024)], `big${i}.bin`, { type: "application/octet-stream" }));
      const target = document.querySelectorAll(".bn-block-content")[0] as HTMLElement;
      const box = target.getBoundingClientRect();
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + box.height / 2 }));
    });
    await expect(page.getByTestId("notice-image-file-too-large")).toBeVisible();
    await page.waitForTimeout(500);
    expect(posts).toEqual([]);
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  });
});

test.describe("copied media blocks", () => {
  const tone = assetFile(wavBytes(1), "wav");
  const doc = assetFile(pdfBytes(), "bin");
  const blocks = [
    { type: "paragraph", content: [{ type: "text", text: "intro" }] },
    { type: "audio", props: { url: `asset:${tone.id}`, name: "tone.wav", caption: "A tone" } },
    { type: "file", props: { url: `asset:${doc.id}`, name: "paper.pdf" } },
    { type: "paragraph", content: [{ type: "text", text: "end" }] },
  ];

  test("a copy keeps asset addresses and no blob address or link, and a paste keeps the blocks whose assets the file holds", async ({ page, server }) => {
    await tune(page);
    const first = newName("copy-a");
    const second = newName("copy-b");
    const third = newName("copy-c");
    await server.putFile(first, docsHostBytes(documentText(blocks, { schema: 1 }), { assets: [tone, doc] }));
    await server.putFile(second, docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "target" }] }], { schema: 1 }), { assets: [tone] }));
    await server.putFile(third, docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "target" }] }], { schema: 1 }), { assets: [tone, doc] }));
    await openFile(page, server, "alice", first);
    await waitEditable(page);
    // After a play, the render of the audio block holds a blob address.
    await page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Play" }).click();
    await expect(page.locator(".bn-media-block[data-kind=audio] audio")).toHaveCount(1);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.evaluate(() => {
      const editor = window.__blocknoteWopi!.editor as unknown as { document: { id: string }[]; setSelection(from: string, to: string): void };
      editor.setSelection(editor.document[0]!.id, editor.document.at(-1)!.id);
    });
    const copied = await page.evaluate(() => {
      const transfer = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData: transfer, bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: transfer });
      document.querySelector(".bn-editor")!.dispatchEvent(event);
      const data: Record<string, string> = {};
      for (const type of transfer.types) data[type] = transfer.getData(type);
      return data;
    });
    for (const [type, value] of Object.entries(copied)) {
      expect(value, type).not.toContain("blob:");
      expect(value, type).not.toMatch(/href="(blob|asset):/i);
    }
    expect(copied["text/html"]).toContain(`asset:${tone.id}`);
    expect(copied["text/plain"] ?? "").toContain("paper.pdf");

    await openFile(page, server, "alice", second);
    await waitEditable(page);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("End");
    await pasteWithFiles(page, copied, []);
    await expect.poll(async () => (await fileBlocks(page)).length).toBe(1);
    const [kept] = await fileBlocks(page);
    expect(kept!.type).toBe("audio");
    expect(kept!.props.url).toBe(`asset:${tone.id}`);
    await expect(page.getByTestId("notice-image-dropped-remote")).toBeVisible();

    await openFile(page, server, "alice", third);
    await waitEditable(page);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("End");
    await pasteWithFiles(page, copied, []);
    await expect.poll(async () => (await fileBlocks(page)).length).toBe(2);
    const both = await fileBlocks(page);
    expect(both.map((block) => [block.type, block.props.url, block.props.name])).toEqual([
      ["audio", `asset:${tone.id}`, "tone.wav"],
      ["file", `asset:${doc.id}`, "paper.pdf"],
    ]);
    await expect(page.getByTestId("notice-image-dropped-remote")).toHaveCount(0);
  });
});
