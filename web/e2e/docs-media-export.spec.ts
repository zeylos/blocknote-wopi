import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { assetFile, docsHostBytes, documentText, mp4Bytes, pdfBytes, wavBytes } from "./docsHelpers";
import { editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";

const newName = (prefix: string) => uniqueName(prefix, "docs");
const text = (value: string) => [{ type: "text", text: value }];
const clip = assetFile(mp4Bytes(), "mp4");
const tone = assetFile(wavBytes(1), "wav");
const doc = assetFile(pdfBytes(), "bin");

const BLOCKS = [
  { type: "paragraph", content: text("before") },
  { type: "video", props: { url: `asset:${clip.id}`, name: "clip.mp4", caption: "The demo" } },
  { type: "audio", props: { url: `asset:${tone.id}`, name: "tone.wav" } },
  { type: "file", props: { url: `asset:${doc.id}`, name: "paper.pdf", caption: "The paper" } },
  { type: "paragraph", content: text("after") },
];

async function openSample(page: Page, server: Parameters<typeof openFile>[1]) {
  await tune(page);
  const name = newName("media-out");
  await server.putFile(name, docsHostBytes(documentText(BLOCKS, { schema: 1 }), { assets: [clip, tone, doc] }));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  return name;
}

async function download(page: Page, action: string): Promise<{ name: string; bytes: Buffer }> {
  const [saved] = await Promise.all([
    page.waitForEvent("download"),
    (async () => {
      await page.getByTestId("file-menu").click();
      await page.getByTestId(`file-${action}`).click();
    })(),
  ]);
  return { name: saved.suggestedFilename(), bytes: readFileSync(await saved.path()) };
}

test.describe("the export of media blocks", () => {
  test("a Word file has the kind, the name, and the caption of each block, no address, and the notice with the loss text", async ({ page, server }) => {
    await openSample(page, server);
    const saved = await download(page, "docx");
    const files = unzipSync(new Uint8Array(saved.bytes));
    const body = new TextDecoder().decode(files["word/document.xml"]);
    for (const wanted of ["Video: ", "clip.mp4", "The demo", "Audio: ", "tone.wav", "File: ", "paper.pdf", "The paper"]) expect(body, wanted).toContain(wanted);
    expect(body).not.toContain("asset:");
    expect(Object.keys(files).filter((entry) => entry.startsWith("word/embeddings") || entry.startsWith("word/media"))).toEqual([]);
    await expect(page.getByTestId("file-notice-items")).toContainText("A video, an audio file, or a file is not in the file.");
  });

  test("a Markdown file has an italic line with the kind and the name, and the caption", async ({ page, server }) => {
    await openSample(page, server);
    const saved = await download(page, "markdown");
    const markdown = saved.bytes.toString("utf8");
    expect(markdown).toMatch(/^\*\\?\[Video: clip\.mp4\\?\]\*$/m);
    expect(markdown).toContain("The demo");
    expect(markdown).toMatch(/^\*\\?\[Audio: tone\.wav\\?\]\*$/m);
    expect(markdown).toMatch(/^\*\\?\[File: paper\.pdf\\?\]\*$/m);
    expect(markdown).toContain("The paper");
    expect(markdown).not.toContain("asset:");
    await expect(page.getByTestId("file-notice-items")).toContainText("A video, an audio file, or a file is not in the file.");
  });
});

test.describe("the print of media blocks", () => {
  test("the name, the kind, and the caption print, and the player and the buttons do not", async ({ page, server }) => {
    await page.addInitScript(() => {
      const state = { calls: 0 };
      (window as unknown as { __print: typeof state }).__print = state;
      window.print = () => {
        state.calls++;
      };
    });
    await openSample(page, server);
    // A played video has a player on the screen. The print hides it and shows its name.
    await page.locator(".bn-media-block[data-kind=audio] .bn-media-button", { hasText: "Play" }).click();
    await expect(page.locator(".bn-media-block[data-kind=audio] audio")).toHaveCount(1);
    await page.getByTestId("file-menu").click();
    await page.getByTestId("file-print").click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __print: { calls: number } }).__print.calls)).toBe(1);
    await page.emulateMedia({ media: "print" });
    const editor = editorLocator(page);
    await expect(editor.locator(".bn-media-block[data-kind=audio] .bn-media-name")).toBeVisible();
    await expect(editor.locator(".bn-media-block[data-kind=audio] .bn-media-name")).toHaveText("tone.wav");
    await expect(editor.locator(".bn-media-block[data-kind=audio] .bn-media-kind")).toBeVisible();
    await expect(editor.locator(".bn-media-block[data-kind=video] .bn-media-name")).toHaveText("clip.mp4");
    await expect(editor.locator(".bn-media-block[data-kind=video] .bn-media-caption")).toHaveText("The demo");
    await expect(editor.locator(".bn-media-block[data-kind=file] .bn-media-name")).toHaveText("paper.pdf");
    await expect(editor.locator(".bn-media-block[data-kind=file] .bn-media-caption")).toHaveText("The paper");
    await expect(editor.locator(".bn-media-block audio")).toBeHidden();
    await expect(editor.locator(".bn-media-button")).toHaveCount(3);
    for (const button of await editor.locator(".bn-media-button").all()) await expect(button).toBeHidden();
  });
});
