import { expect, test } from "./fixtures";
import { mp4Bytes, pasteWithFiles, pdfBytes, slash, uploadInPanel } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";

// The sequence of the Drive test y: a pasted file in the first block, then a video by the slash menu and the panel.

type Block = { type: string; content?: unknown };

test("a pasted file in the first block needs a click on the trailing block before a video goes in by the slash menu", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("paste-then-video", "docs");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  await pasteWithFiles(page, {}, [{ name: "paper.pdf", type: "application/pdf", bytes: pdfBytes() }]);
  await expect(page.locator(".bn-media-block")).toHaveCount(1);
  // BlockNote draws the trailing block as a widget, not as a block: a click on it adds the empty paragraph.
  expect(((await editorBlocks(page)) as Block[]).map((block) => block.type)).toEqual(["file"]);
  await page.locator(".bn-trailing-block").dispatchEvent("mousedown");
  await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map((block) => block.type)).toEqual(["file", "paragraph"]);
  await slash(page, "video", "Video");
  await uploadInPanel(page, { name: "clip.mp4", type: "video/mp4", bytes: mp4Bytes() });
  await expect(page.locator(".bn-media-block")).toHaveCount(2);
  await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map((block) => block.type)).toEqual(["file", "video", "paragraph"]);
});
