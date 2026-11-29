import { expect, test } from "./fixtures";
import { GIF_BYTES, assetFile, docsHostBytes, documentText, pngBytes, shownImages } from "./docsHelpers";
import { editorLocator, openFile, tune, uniqueName } from "./helpers";
import { controlProbe, startProbe } from "./probe";

// An asset of a raster type shows at a `blob:` address of a fixed type, and any other asset, an SVG too, shows the missing image: the page never draws SVG bytes.
// The new tab below has no opener. It is the effect of "open image in new tab" and of a paste in the address bar.

const text = (value: string) => ({ type: "text", text: value });

const hostileSvg = (probe: string) =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20" onload="fetch('${probe}/svg-onload');document.documentElement.setAttribute('data-onload','ran')">` +
      `<script><![CDATA[document.documentElement.setAttribute('data-script','ran '+location.origin);fetch('${probe}/svg-script');try{window.top.__pwned.push('script')}catch(e){}]]></script>` +
      `<image href="${probe}/svg-image.png" width="10" height="10"/><rect width="40" height="20" fill="#36c"/></svg>`,
  );

// A GIF that holds a page after its image data: a browser that guesses the type could show the page.
const polyglot = (probe: string) =>
  new Uint8Array([...Buffer.from(GIF_BYTES), ...new TextEncoder().encode(`<html><body><script>document.documentElement.setAttribute('data-script','ran');fetch('${probe}/polyglot')</script></body></html>`)]);

test("an SVG asset shows the missing image with no address of its bytes, and a raster asset has an object address of a fixed type", async ({ page, server, context }) => {
  const probe = await startProbe();
  try {
    await controlProbe(probe);
    await page.addInitScript(() => void ((window as unknown as { __pwned: string[] }).__pwned = []));
    await tune(page);
    const svg = assetFile(hostileSvg(probe.origin), "svg");
    const png = assetFile(pngBytes([1, 2, 3]), "png");
    const gif = assetFile(polyglot(probe.origin), "gif");
    const blocks = [
      { type: "paragraph", content: [text("before")] },
      { type: "image", props: { url: `asset:${svg.id}`, name: "svg" } },
      { type: "image", props: { url: `asset:${png.id}`, name: "png" } },
      { type: "image", props: { url: `asset:${gif.id}`, name: "gif" } },
    ];
    const name = uniqueName("asset-address", "docs");
    await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [svg, png, gif] }));
    await openFile(page, server, "alice", name);
    await expect.poll(async () => (await shownImages(page)).filter((image) => image.width > 0).length, { timeout: 20_000 }).toBe(3);
    const images = await shownImages(page);
    expect(images[0]!.missing).toBe(true);
    expect(images[0]!.src.startsWith("data:image/svg+xml,")).toBe(true);
    expect(images[0]!.src.includes("probe")).toBe(false);
    expect(images[1]!.src.startsWith("blob:")).toBe(true);
    expect(images[2]!.src.startsWith("blob:")).toBe(true);
    // The page makes an object address for the PNG and the GIF only.
    expect(await page.evaluate(() => Array.from(document.querySelectorAll("[src],[href],[data]")).filter((element) => /^blob:/i.test(element.getAttribute("src") ?? "")).length)).toBe(2);
    await editorLocator(page).locator('[data-content-type="image"] img').first().hover();
    await page.waitForTimeout(1_000);
    expect(await page.evaluate(() => [document.documentElement.getAttribute("data-script"), document.documentElement.getAttribute("data-onload")])).toEqual([null, null]);
    expect(await page.evaluate(() => (window as unknown as { __pwned: string[] }).__pwned)).toEqual([]);

    // The page itself sent nothing to the probe: the image in an <img> runs no script and asks for no file.
    expect(probe.hits.filter((hit) => !hit.includes("/control"))).toEqual([]);

    const hitsAfterDataTab = probe.hits.length;

    // A PNG and the polyglot GIF at their object addresses in a new tab: an image document or an error, never a page.
    for (const address of [images[1]!.src, images[2]!.src]) {
      const tab = await context.newPage();
      await tab.goto(address).catch(() => undefined);
      await tab.waitForTimeout(500);
      const kind = await tab.evaluate(() => ({ type: document.contentType, marker: document.documentElement.getAttribute("data-script"), scripts: document.querySelectorAll("script").length })).catch(() => ({ type: "error", marker: null, scripts: 0 }));
      console.log(`BLOB TAB ${address.slice(0, 30)}: ${JSON.stringify(kind)}`);
      expect(kind.type === "error" || kind.type.startsWith("image/"), JSON.stringify(kind)).toBe(true);
      expect(kind.marker).toBeNull();
      expect(kind.scripts).toBe(0);
      await tab.close();
    }
    await page.waitForTimeout(500);
    expect(probe.hits.length, "the object addresses of the PNG and of the polyglot GIF run no script").toBe(hitsAfterDataTab);
  } finally {
    await probe.close();
  }
});
