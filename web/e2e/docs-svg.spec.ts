import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { assetFile, bigPngBytes, docsHostBytes, documentText, dropFiles, imageBlocks, pasteWithFiles, shownImages, slash, uploadInPanel, useBomb } from "./docsHelpers";
import { editorLocator, openFile, tune, uniqueName, waitEditable, watchForeign } from "./helpers";
import { controlProbe, startProbe } from "./probe";
import { MISSING_IMAGE } from "../src/profiles/docs/missing";

type Server = Parameters<typeof openFile>[1];

async function openNew(page: Page, server: Server, prefix: string) {
  await tune(page);
  const name = uniqueName(prefix, "docs");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

function countAssetUploads(page: Page): () => number {
  let uploads = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/assets/.test(request.url())) uploads++;
  });
  return () => uploads;
}

/** The time that the page needs to answer a frame and a key press. A blocked main thread gives a large number. */
async function answerTime(page: Page, key: string): Promise<number> {
  const start = Date.now();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await editorLocator(page).locator('[data-content-type="paragraph"]').first().click();
  await page.keyboard.type(key);
  await expect(editorLocator(page)).toContainText(key, { timeout: 5_000 });
  return Date.now() - start;
}

const MARKER = "SVGMARK";

interface Spy {
  decodes: string[];
  notices: string[];
}
type SpyWindow = { __spy: Spy };

/** Records each place where the page could decode a user SVG, and each notice that the page shows. The own placeholder of the page is no decode. */
async function installSpy(page: Page): Promise<() => Promise<Spy>> {
  await page.addInitScript(
    ([placeholder, marker]) => {
      const spy: Spy = { decodes: [], notices: [] };
      (window as unknown as SpyWindow).__spy = spy;
      const suspect = (value: unknown): boolean => {
        const text = String(value);
        if (text === placeholder) return false;
        if (/^\s*data:image\/svg/i.test(text) || text.includes(marker)) return true;
        try {
          return decodeURIComponent(text).includes(marker);
        } catch {
          return false;
        }
      };
      const note = (how: string, value: unknown) => spy.decodes.push(`${how}: ${String(value).slice(0, 80)}`);
      const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!;
      Object.defineProperty(HTMLImageElement.prototype, "src", {
        configurable: true,
        get: source.get,
        set(this: HTMLImageElement, value: string) {
          if (suspect(value)) note("img.src", value);
          source.set!.call(this, value);
        },
      });
      const setAttribute = Element.prototype.setAttribute;
      Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
        if (/^(src|srcset|href|xlink:href|data)$/i.test(name) && suspect(value)) note(`${this.localName}.setAttribute(${name})`, value);
        return setAttribute.call(this, name, value);
      };
      const parse = DOMParser.prototype.parseFromString;
      DOMParser.prototype.parseFromString = function (this: DOMParser, text: string, type: DOMParserSupportedType) {
        if (type === "image/svg+xml") note("DOMParser", text);
        return parse.call(this, text, type);
      };
      const bitmap = window.createImageBitmap;
      window.createImageBitmap = function (this: unknown, image: ImageBitmapSource, ...rest: unknown[]) {
        if (image instanceof Blob && /svg/i.test(image.type)) note("createImageBitmap", image.type);
        return (bitmap as (...args: unknown[]) => Promise<ImageBitmap>).call(window, image, ...rest);
      } as typeof createImageBitmap;
      const objectUrl = URL.createObjectURL;
      URL.createObjectURL = function (this: unknown, object: Blob | MediaSource) {
        if (object instanceof Blob && /svg/i.test(object.type)) note("createObjectURL", object.type);
        return objectUrl.call(URL, object);
      };
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            for (const found of [node, ...node.querySelectorAll('[data-testid^="notice-image-"]')]) {
              const id = found.getAttribute("data-testid");
              if (id?.startsWith("notice-image-")) spy.notices.push(id);
            }
          }
        }
      }).observe(document, { childList: true, subtree: true });
    },
    [MISSING_IMAGE, MARKER] as const,
  );
  return () => page.evaluate(() => (window as unknown as SpyWindow).__spy);
}

const hostileSvg = (origin: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20" onload="window.__pwned.push('onload');fetch('${origin}/onload')">` +
  `<!--${MARKER}--><style>rect{fill:url(${origin}/fill.svg#f)}</style>` +
  `<script>window.__pwned.push('script');fetch('${origin}/script')</script>` +
  `<image href="${origin}/image.png" width="5" height="5"/><a xlink:href="${origin}/link"><rect width="40" height="20"/></a></svg>`;

test.describe("an SVG that a user inserts", () => {
  test("is refused by the file panel, a paste, a drop, and a pasted data address, with one notice, no block, and no request", async ({ page, server }) => {
    const probe = await startProbe();
    try {
      await controlProbe(probe);
      await page.addInitScript(() => void ((window as unknown as { __pwned: string[] }).__pwned = []));
      const spy = await installSpy(page);
      const foreign = await watchForeign(page);
      await openNew(page, server, "svg-refused");
      const uploads = countAssetUploads(page);
      const bytes = new TextEncoder().encode(hostileSvg(probe.origin));
      const file = (name: string, type: string) => ({ name, type, bytes });
      const refused = async (): Promise<void> => {
        await expect(page.getByTestId("notice-image-image-svg")).toContainText("does not accept SVG");
        await page.waitForTimeout(300);
        expect((await spy()).notices, "one notice, and no other").toEqual(["notice-image-image-svg"]);
        await page.evaluate(() => void ((window as unknown as SpyWindow).__spy.notices.length = 0));
        expect(await imageBlocks(page)).toEqual([]);
        expect(await shownImages(page)).toEqual([]);
        await page.getByTestId("image-close").click();
        await expect(page.locator('[data-testid^="notice-image-"]')).toHaveCount(0);
      };

      await slash(page, "image", "Image");
      await uploadInPanel(page, file("panel.svg", "image/svg+xml"));
      await refused();
      await page.keyboard.press("Escape");

      await pasteWithFiles(page, {}, [file("paste.svg", "image/svg+xml")]);
      await refused();
      await pasteWithFiles(page, {}, [file("claims.png", "image/png")]);
      await refused();

      await dropFiles(page, [file("drop", "image/svg+xml")], 0);
      await refused();

      await editorLocator(page).locator('[data-content-type="paragraph"]').first().click();
      const based = `data:image/svg+xml;base64,${Buffer.from(bytes).toString("base64")}`;
      await pasteWithFiles(page, { "text/html": `<p>x</p><img src="${based}" alt="data">` }, []);
      await refused();
      const plain = `data:image/svg+xml,${encodeURIComponent(hostileSvg(probe.origin))}`;
      await pasteWithFiles(page, { "text/html": `<p>y</p><img src="${plain}" alt="data">` }, []);
      await refused();

      expect(uploads()).toBe(0);
      expect((await spy()).decodes, "the page never decodes the SVG").toEqual([]);
      expect(await page.evaluate(() => (window as unknown as { __pwned: string[] }).__pwned)).toEqual([]);
      expect(probe.hits.filter((hit) => !hit.includes("/control"))).toEqual([]);
      expect(await foreign.list(), "no request leaves the page").toEqual([]);
    } finally {
      await probe.close();
    }
  });
});

test.describe("an archive that already holds an SVG asset", () => {
  test("shows the missing image for each, makes no data or object address for it, and the tab stays responsive", async ({ page, server, browserName }) => {
    const probe = await startProbe();
    try {
      await controlProbe(probe);
      await page.addInitScript(() => void ((window as unknown as { __pwned: string[] }).__pwned = []));
      const spy = await installSpy(page);
      await tune(page);
      const hostile = assetFile(new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="window.top.__pwned.push('x')"><script>window.top.__pwned.push('s');fetch('${probe.origin}/s')</script><image href="${probe.origin}/i.png" width="5" height="5"/><rect width="40" height="20"/></svg>`), "svg");
      const bomb = assetFile(useBomb(20), "svg");
      const blocks = [
        { type: "paragraph", content: [{ type: "text", text: "before" }] },
        { type: "image", props: { url: `asset:${hostile.id}`, name: "hostile.svg" } },
        { type: "image", props: { url: `asset:${bomb.id}`, name: "bomb.svg" } },
      ];
      const name = uniqueName("svg-asset", "docs");
      await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [hostile, bomb] }));
      const start = Date.now();
      await openFile(page, server, "alice", name);
      await waitEditable(page);
      await expect.poll(async () => (await shownImages(page)).filter((image) => image.missing).length, { timeout: 10_000 }).toBe(2);
      const answered = await answerTime(page, "Z");
      console.log(`SVG ASSET ${browserName}: editor and placeholders after ${Date.now() - start} ms, answer after ${answered} ms`);
      expect(answered).toBeLessThan(3_000);
      for (const image of await shownImages(page)) {
        expect(image.src.startsWith("blob:")).toBe(false);
        expect(image.src.startsWith("data:image/svg+xml;base64,")).toBe(false);
        expect(image.src.startsWith("data:image/svg+xml,")).toBe(true);
      }
      await page.waitForTimeout(500);
      expect((await spy()).decodes, "the page never decodes the SVG").toEqual([]);
      expect(await page.evaluate(() => (window as unknown as { __pwned: string[] }).__pwned)).toEqual([]);
      expect(probe.hits.filter((hit) => !hit.includes("/control"))).toEqual([]);
    } finally {
      await probe.close();
    }
  });
});

test.describe("an image block whose address is an SVG data address", () => {
  test("a copy and a drag start put no SVG address in a live element, and the tab stays responsive", async ({ page, server, browserName }) => {
    const spy = await installSpy(page);
    await tune(page);
    const bomb = new TextDecoder().decode(useBomb(20)).replace("<defs>", `<!--${MARKER}--><defs>`);
    const url = `data:image/svg+xml,${encodeURIComponent(bomb)}`;
    const name = uniqueName("svg-copy", "docs");
    await server.putFile(name, docsHostBytes(documentText([{ type: "image", props: { url, name: "bomb.svg", caption: "Cap" } }, { type: "paragraph", content: [{ type: "text", text: "after" }] }])));
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await expect.poll(async () => (await shownImages(page)).filter((image) => image.missing).length, { timeout: 10_000 }).toBe(1);
    expect((await imageBlocks(page))[0]!.props.url).toBe(url);

    const picture = page.locator('.bn-editor [data-content-type="image"] img.bn-visual-media');
    await picture.click();
    const start = Date.now();
    const copy = await page.evaluate(() => {
      const copied = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData: copied, bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: copied });
      document.querySelector(".bn-editor")!.dispatchEvent(event);
      return { html: copied.getData("text/html"), text: copied.getData("text/plain"), prevented: event.defaultPrevented };
    });
    await picture.hover();
    const handle = page.locator('.bn-side-menu [draggable="true"]').first();
    await expect(handle).toBeVisible();
    const drag = await handle.evaluate((element) => {
      const dragged = new DataTransfer();
      element.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dragged, bubbles: true, cancelable: true }));
      return { html: dragged.getData("text/html"), text: dragged.getData("text/plain"), inner: dragged.getData("blocknote/html") };
    });
    const answered = await answerTime(page, "Y");
    console.log(`SVG COPY ${browserName}: copy and drag start in ${Date.now() - start} ms, answer after ${answered} ms`);
    expect(copy.prevented).toBe(true);
    expect(copy.html).toContain("Cap");
    expect(drag.html, "the drag handle put the block on the drag data").toContain("Cap");
    for (const text of [copy.html, copy.text, drag.html, drag.text]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toMatch(/data:image\/svg/i);
    }
    // The internal form of a drag keeps the address in a data attribute of a div: no element of it loads an address.
    expect(drag.inner).not.toMatch(/<(img|video|audio|source|object|embed|iframe|image|a)\b/i);
    expect(answered).toBeLessThan(3_000);
    expect((await spy()).decodes, "the page never decodes the SVG").toEqual([]);
  });
});

test.describe("an image with too many pixels", () => {
  const big = { name: "huge.png", type: "image/png", bytes: bigPngBytes(20_000, 20_000) };

  test("a PNG of 20000 by 20000 pixels is a small file, and the page refuses it with the notice before the upload", async ({ page, server }) => {
    expect(big.bytes.length).toBeLessThan(200 * 1024);
    await openNew(page, server, "png-huge");
    const uploads = countAssetUploads(page);
    await pasteWithFiles(page, {}, [big]);
    await expect(page.getByTestId("notice-image-image-dimensions")).toBeVisible();
    await page.getByTestId("image-close").click();
    await dropFiles(page, [big], 0);
    await expect(page.getByTestId("notice-image-image-dimensions")).toBeVisible();
    await page.waitForTimeout(300);
    expect(uploads()).toBe(0);
    expect(await imageBlocks(page)).toEqual([]);
  });

  test("a PNG at the limit of the longest side goes in", async ({ page, server }) => {
    await openNew(page, server, "png-limit");
    await pasteWithFiles(page, {}, [{ name: "wide.png", type: "image/png", bytes: bigPngBytes(16_384, 1) }]);
    await expect.poll(async () => (await imageBlocks(page)).length).toBe(1);
  });
});
