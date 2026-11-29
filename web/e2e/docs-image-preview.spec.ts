import { expect, test } from "./fixtures";
import { assetFile, bigPngBytes, docsHostBytes, documentText, pngBytes, shownImages } from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable } from "./helpers";
import type { Page } from "@playwright/test";

const small = assetFile(pngBytes([9, 99, 199], 200, 150), "png");
const big = assetFile(bigPngBytes(2400, 1200), "png");
const tiny = assetFile(pngBytes([200, 90, 9], 30, 20), "png");
const MISSING = `asset:${"a".repeat(32)}`;

function host(caption = "") {
  const blocks = [
    { type: "paragraph", content: [{ type: "text", text: "intro" }] },
    { type: "image", props: { url: `asset:${small.id}`, name: "small.png", caption } },
    { type: "image", props: { url: `asset:${big.id}`, name: "big.png" } },
    { type: "image", props: { url: MISSING, name: "gone.png" } },
    { type: "image", props: { url: `asset:${tiny.id}`, name: "tiny.png" } },
    { type: "paragraph", content: [{ type: "text", text: "outro" }] },
  ];
  return docsHostBytes(documentText(blocks), { assets: [small, big, tiny] });
}

const images = (page: Page) => editorLocator(page).locator('[data-content-type="image"]');
const dialog = (page: Page) => page.getByRole("dialog");
// Two frames end any work that a press or a wheel has queued, so that a test of "nothing happens" does not wait for a fixed time.
const frames = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const localUpdates = (page: Page) => page.evaluate(() => window.__blocknoteWopi!.client.status.localUpdates);

async function open(page: Page, server: Parameters<typeof openFile>[1], user: "alice" | "bob", caption = "") {
  await tune(page);
  const name = uniqueName("img-preview", "docs");
  await server.putFile(name, host(caption));
  await openFile(page, server, user, name);
  await expect.poll(async () => (await shownImages(page)).filter((image) => image.width > 0 && !image.missing).length).toBe(3);
  return name;
}

test.describe("the preview of an image", () => {
  test("a writer opens it with a double click and with the button; Escape closes; the document does not change", async ({ page, server }) => {
    await open(page, server, "alice", "A blue square");
    await waitEditable(page);
    const before = JSON.stringify(await editorBlocks(page));
    const updates = await localUpdates(page);
    const first = images(page).nth(0);

    await first.locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toHaveAttribute("aria-modal", "true");
    await expect(dialog(page)).toContainText("A blue square");
    await expect(dialog(page).getByRole("button", { name: "Close" })).toBeFocused();
    expect(await dialog(page).locator("img").getAttribute("src")).toMatch(/^blob:/);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);

    await first.locator("img").hover();
    const button = first.getByRole("button", { name: "Open the image in a larger view" });
    await expect(button).toBeVisible();
    await button.click();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();

    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
    expect(await localUpdates(page)).toBe(updates);
  });

  test("a click on the background and the close button close it; the editor is inert and typing changes nothing", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    const before = JSON.stringify(await editorBlocks(page));
    const updates = await localUpdates(page);

    await images(page).nth(0).locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
    await expect(editorLocator(page).locator("xpath=ancestor::*[@inert]")).toHaveCount(1);
    await expect(dialog(page).getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.type("hello");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Close" })).toBeFocused();
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
    await dialog(page).click({ position: { x: 5, y: 5 } });
    await expect(dialog(page)).toHaveCount(0);

    await images(page).nth(0).locator("img").dblclick();
    await dialog(page).getByRole("button", { name: "Close" }).click();
    await expect(dialog(page)).toHaveCount(0);

    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
    expect(await localUpdates(page)).toBe(updates);
  });

  test("Enter and Space on the focused button open it in a writer page; the keys do not change the document", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    const outro = editorLocator(page).getByText("outro", { exact: true });
    await outro.click();
    await page.keyboard.press("End");
    const before = JSON.stringify(await editorBlocks(page));
    const updates = await localUpdates(page);
    const first = images(page).nth(0);
    await first.locator("img").hover();
    const button = first.getByRole("button", { name: "Open the image in a larger view" });
    await button.click();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();

    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    await page.keyboard.press("Space");
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(button).toBeFocused();
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);

    await page.keyboard.press("Tab");
    await expect(button).not.toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
    expect(await localUpdates(page)).toBe(updates);
  });

  test("a reader opens it with Enter and Space on the focused button", async ({ page, server }) => {
    await open(page, server, "bob");
    const button = images(page).nth(0).getByRole("button", { name: "Open the image in a larger view" });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await page.keyboard.press("Space");
    await expect(dialog(page)).toBeVisible();
  });

  test("a double click on the button leaves the preview open", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    const first = images(page).nth(0);
    await first.locator("img").hover();
    await first.getByRole("button", { name: "Open the image in a larger view" }).dblclick();
    await expect(dialog(page)).toBeVisible();
    await frames(page);
    await expect(dialog(page)).toBeVisible();
  });

  test("a wheel over the preview does not scroll the page behind", async ({ page, server }) => {
    await open(page, server, "alice");
    await page.setViewportSize({ width: 1000, height: 400 });
    const scroller = page.locator(".shell-body");
    await expect.poll(() => scroller.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeGreaterThan(100);
    await scroller.evaluate((node) => node.scrollTo(0, 60));
    await images(page).nth(1).locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
    const top = await scroller.evaluate((node) => node.scrollTop);
    expect(top).toBeGreaterThan(0);
    await page.mouse.move(500, 200);
    await page.mouse.wheel(0, 300);
    await page.mouse.wheel(0, -300);
    await frames(page);
    expect(await scroller.evaluate((node) => node.scrollTop)).toBe(top);
  });

  test("a small image has no button, and the double click still opens it", async ({ page, server }) => {
    await open(page, server, "alice");
    const small = images(page).nth(3);
    await expect(small.locator("img")).toBeVisible();
    await expect(small.getByRole("button", { name: "Open the image in a larger view" })).toBeHidden();
    await small.locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
  });

  test("the full HTML of the blocks has no button", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    const html = await page.evaluate(() => {
      const editor = window.__blocknoteWopi!.editor!;
      return editor.blocksToFullHTML(editor.document.filter((block) => block.type === "image"));
    });
    expect(html).toContain("bn-visual-media");
    expect(html).not.toContain("bn-image-preview-open");
  });

  test("a click on the image switches between fit and 100 %, and only when the image is larger than the window", async ({ page, server }) => {
    await open(page, server, "alice");
    await page.setViewportSize({ width: 1000, height: 700 });
    await images(page).nth(1).locator("img").dblclick();
    const view = dialog(page).locator("img");
    await expect(view).toBeVisible();
    await expect.poll(async () => (await view.boundingBox())!.width).toBeLessThanOrEqual(1000);
    await expect(view).toHaveCSS("cursor", "zoom-in");
    await view.click();
    await expect(view).toHaveCSS("cursor", "zoom-out");
    await expect.poll(async () => (await view.boundingBox())!.width).toBeGreaterThanOrEqual(2400);
    await view.click();
    await expect(view).toHaveCSS("cursor", "zoom-in");
    await page.keyboard.press("Escape");

    await images(page).nth(0).locator("img").dblclick();
    await expect(view).toBeVisible();
    await expect(view).not.toHaveCSS("cursor", "zoom-in");
    const box = (await view.boundingBox())!;
    await view.click();
    expect((await view.boundingBox())!.width).toBe(box.width);
    expect(box.width).toBeLessThanOrEqual(200);
  });

  test("a reader opens it", async ({ page, server }) => {
    await open(page, server, "bob");
    await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
    const first = images(page).nth(0);
    await first.locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await first.locator("img").hover();
    await first.getByRole("button", { name: "Open the image in a larger view" }).click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole("button", { name: "Close" }).click();
    await expect(dialog(page)).toHaveCount(0);
  });

  test("a missing image has no button and no preview", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page)).filter((image) => image.missing).length).toBe(1);
    const gone = images(page).nth(2);
    await expect(gone.locator("img")).toHaveAttribute("data-missing", "true");
    await expect(gone.getByRole("button", { name: "Open the image in a larger view" })).toBeHidden();
    await gone.locator("img").dblclick();
    await expect(dialog(page)).toHaveCount(0);
  });

  test("the button never shows in the copy of the block, and the preview makes no request", async ({ page, server }) => {
    await open(page, server, "alice");
    await waitEditable(page);
    const html = await page.evaluate(() => {
      const editor = window.__blocknoteWopi!.editor!;
      return editor.blocksToHTMLLossy(editor.document.filter((block) => block.type === "image"));
    });
    expect(html).not.toContain("<button");
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await images(page).nth(0).locator("img").dblclick();
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    expect(requests.filter((url) => !url.startsWith("blob:") && !url.startsWith("data:") && !url.includes("/ws"))).toEqual([]);
  });

  test.describe("an image low in the view", () => {
    const low = assetFile(bigPngBytes(600, 300), "png");
    const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

    async function openTall(page: Page, server: Parameters<typeof openFile>[1], user: "alice" | "bob") {
      await tune(page);
      await page.setViewportSize({ width: 1000, height: 600 });
      const name = uniqueName("img-low", "docs");
      const blocks = [...Array.from({ length: 30 }, (_, i) => paragraph(`line ${i}`)), { type: "image", props: { url: `asset:${low.id}`, name: "low.png", caption: "A low image" } }, paragraph("outro")];
      await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [low] }));
      await openFile(page, server, user, name);
      await expect.poll(async () => (await shownImages(page)).filter((image) => image.width > 0 && !image.missing).length).toBe(1);
      const scroller = page.locator(".shell-body");
      const picture = images(page).first().locator("img");
      // The first click scrolls the block by about 250 px, so the second press at this point lands on the caption.
      await scroller.evaluate((node, shown) => {
        const box = node.querySelector<HTMLElement>('.bn-editor [data-content-type="image"] img')!.getBoundingClientRect();
        node.scrollTop += box.top - (node.getBoundingClientRect().bottom - shown);
      }, 150);
      const box = (await picture.boundingBox())!;
      const view = (await scroller.boundingBox())!;
      await page.evaluate(() => {
        const seen: string[] = [];
        (window as unknown as { __presses: string[] }).__presses = seen;
        document.addEventListener("mousedown", (event) => seen.push((event.target as Element).closest(".bn-file-caption") ? "caption" : (event.target as Element).tagName), true);
      });
      return { scroller, picture, point: { x: box.x + box.width / 2, y: view.y + view.height - 87 } };
    }

    test("a double click opens it although the first click scrolls the block", async ({ page, server }) => {
      const { scroller, point } = await openTall(page, server, "alice");
      await waitEditable(page);
      const before = await scroller.evaluate((node) => node.scrollTop);
      await page.mouse.dblclick(point.x, point.y);
      await expect(dialog(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      expect(await scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(before);
      expect(await page.evaluate(() => (window as unknown as { __presses: string[] }).__presses)).toEqual(["IMG", "caption"]);
    });

    test("the caption is not editable text", async ({ page, server }) => {
      await openTall(page, server, "alice");
      await waitEditable(page);
      expect(await images(page).first().locator(".bn-file-caption").evaluate((node) => (node as HTMLElement).isContentEditable)).toBe(false);
    });

    test("a reader opens it the same way", async ({ page, server }) => {
      const { point } = await openTall(page, server, "bob");
      await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
      await page.mouse.dblclick(point.x, point.y);
      await expect(dialog(page)).toBeVisible();
    });

    test("a single click only selects, and a double click on a resize handle does not open it", async ({ page, server }) => {
      const { picture, point } = await openTall(page, server, "alice");
      await waitEditable(page);
      await page.mouse.click(point.x, point.y);
      await frames(page);
      await expect(dialog(page)).toHaveCount(0);
      await picture.hover();
      const handle = images(page).first().locator(".bn-resize-handle").first();
      await expect(handle).toBeVisible();
      await handle.dblclick();
      await frames(page);
      await expect(dialog(page)).toHaveCount(0);
    });
  });
});
