import { expect, test } from "./fixtures";
import {
  archiveEntries,
  assetEntries,
  docsHostBytes,
  documentOfHost,
  documentText,
  imageBlocks,
  parsedBlocks,
  pasteWithFiles,
  pngBytes,
  shownImages,
  waitForHostArchive,
  waitForHostDocument,
} from "./docsHelpers";
import { editorBlocks, editorLocator, openFile, tune, uniqueName, waitEditable, waitServerHolds, watchForeign } from "./helpers";
import type { Page } from "@playwright/test";

const newName = (prefix: string) => uniqueName(prefix, "docs");

async function problemsOf(page: Page) {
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

async function openNew(page: Page, server: Parameters<typeof openFile>[1], prefix = "paste") {
  await tune(page);
  const name = newName(prefix);
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

const paste = (page: Page, items: Record<string, string>) => pasteWithFiles(page, items, []);

type Block = { type: string; props: Record<string, unknown>; content?: { text?: string }[] };
const blocksOfType = async (page: Page, type: string) => ((await editorBlocks(page)) as Block[]).filter((block) => block.type === type);
const textOf = (block: Block) => (block.content ?? []).map((part) => part.text ?? "").join("");
const notice = (page: Page, kind: string) => page.getByTestId(`notice-${kind}`);

// The three forms of a callout of Docs.
const CALLOUT_FORMS: Record<string, { items: Record<string, string>; emoji: string; colour: string }> = {
  "text/html of the server of Docs": {
    items: { "text/html": '<aside role="note" data-emoji="🔥" data-background-color="red" data-text-alignment="left"><p><span aria-hidden="true" data-emoji="🔥">🔥 </span>careful</p></aside>' },
    emoji: "🔥",
    colour: "red",
  },
  "text/html of the client of Docs": {
    items: { "text/html": '<div data-emoji="⚠️" data-background-color="orange" class="bn-callout"><button type="button">⚠️</button><p class="inline-content">careful</p></div>' },
    emoji: "⚠️",
    colour: "orange",
  },
  "the internal type of BlockNote": {
    items: {
      "blocknote/html":
        '<div data-node-type="blockGroup"><div data-node-type="blockContainer" data-id="x1"><div class="bn-block-content" data-content-type="callout" data-emoji="🎯" data-background-color="green"><p class="bn-inline-content">careful</p></div></div></div>',
      "text/html": "<p>careful</p>",
      "text/plain": "careful",
    },
    emoji: "🎯",
    colour: "green",
  },
};

test.describe("a callout of Docs", () => {
  for (const [label, form] of Object.entries(CALLOUT_FORMS)) {
    test(`stays a callout with its emoji and its colour: ${label}`, async ({ page, server }) => {
      const problems = await problemsOf(page);
      const name = await openNew(page, server);
      await paste(page, form.items);
      await expect.poll(async () => (await blocksOfType(page, "callout")).length).toBe(1);
      const [callout] = await blocksOfType(page, "callout");
      expect(callout!.props).toMatchObject({ emoji: form.emoji, backgroundColor: form.colour });
      expect(textOf(callout!)).toBe("careful");
      await expect(editorLocator(page).locator('.bn-block-content[data-content-type="callout"]')).toHaveAttribute("data-background-color", form.colour);
      await waitServerHolds(page);
      const saved = await waitForHostDocument(server, name, (json) => json.includes('"type":"callout"'));
      expect(saved.json).toContain(form.emoji);
      expect(await problems.violations()).toEqual([]);
      expect(problems.errors).toEqual([]);
    });
  }
});

test.describe("hostile clipboard content", () => {
  const TEXT = "<script>window.__pwned.push('script')</script> &lt;b&gt;x&lt;/b&gt; <img src=x onerror=\"window.__pwned.push('img')\"> <svg onload=\"window.__pwned.push('svg')\"></svg>";

  for (const type of ["text/plain", "text/html", "blocknote/html"]) {
    test(`text with <script> and &lt; forms stays text: ${type}`, async ({ page, server }) => {
      const problems = await problemsOf(page);
      await openNew(page, server);
      const escaped = TEXT.replace(/</g, "&lt;");
      const payload =
        type === "text/plain"
          ? TEXT
          : type === "text/html"
            ? `<p>${escaped}</p>`
            : `<div data-node-type="blockGroup"><div data-node-type="blockContainer"><div class="bn-block-content" data-content-type="paragraph"><p class="bn-inline-content">${escaped}</p></div></div></div>`;
      await paste(page, { [type]: payload });
      await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map(textOf).join(" ")).toContain("<script>");
      const text = ((await editorBlocks(page)) as Block[]).map(textOf).join(" ");
      expect(text).toContain("<img src=x");
      expect(text).toContain(type === "text/plain" ? "&lt;b&gt;x&lt;/b&gt;" : "<b>x</b>");
      expect(await editorLocator(page).locator("script, img, svg, b").count()).toBe(0);
      await page.waitForTimeout(300);
      expect(await problems.pwned()).toEqual([]);
      expect(await problems.violations()).toEqual([]);
      expect(problems.errors).toEqual([]);
    });
  }

  test("a hostile colour, emoji, alignment, and language are repaired, and no style or request comes from them", async ({ page, server }) => {
    const problems = await problemsOf(page);
    await openNew(page, server);
    await paste(page, {
      "text/html":
        '<aside role="note" data-emoji="x" data-background-color="red;background:url(https://remote.example/p.png)" data-text-alignment="evil"><p>one</p></aside>' +
        `<aside role="note" data-emoji="${"e".repeat(60)}" data-background-color="javascript:alert(1)"><p>two</p></aside>` +
        '<pre><code data-language="x&quot; onmouseover=&quot;alert(1)">code</code></pre>' +
        '<h1 data-background-color="url(https://remote.example/h.png)" data-text-color="expression(1)" style="background:url(https://remote.example/s.png)">head</h1>',
    });
    await expect.poll(async () => (await blocksOfType(page, "callout")).length).toBe(2);
    const callouts = await blocksOfType(page, "callout");
    expect(callouts[0]!.props).toMatchObject({ backgroundColor: "default", textAlignment: "left" });
    expect(callouts[1]!.props).toMatchObject({ emoji: "💡", backgroundColor: "default" });
    for (const block of (await editorBlocks(page)) as Block[]) {
      for (const [key, value] of Object.entries(block.props ?? {})) {
        if (typeof value === "string" && ["backgroundColor", "textColor"].includes(key)) expect(["default", "gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"], `${block.type}.${key}`).toContain(value);
      }
    }
    // The language is a text that the editor puts in an attribute with `setAttribute`: it never becomes a handler.
    expect(await editorLocator(page).locator('[style*="remote.example"], [data-background-color*="remote"]').count()).toBe(0);
    expect(await page.evaluate(() => Array.from(document.querySelectorAll(".bn-editor *")).filter((el) => el.getAttributeNames().some((name) => name.startsWith("on"))).length)).toBe(0);
    await page.waitForTimeout(500);
    expect(await problems.violations(), "no request and no policy violation").toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("the Docs blocks that the schema lacks keep their text as paragraphs", async ({ page, server }) => {
    await openNew(page, server);
    await paste(page, {
      "text/html":
        '<div data-content-type="pdf" data-url="https://docs.example/a.pdf"><p>report.pdf</p></div><div data-content-type="uploadLoader"><p>uploading</p></div><div data-content-type="column"><p>column text</p></div><p><span data-inline-content-type="userMention" data-user-id="7">@Ann</span> says hi</p>',
    });
    await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map(textOf).join(" | ")).toContain("@Ann");
    const text = ((await editorBlocks(page)) as Block[]).map(textOf).join(" | ");
    for (const word of ["report.pdf", "uploading", "column text", "says hi"]) expect(text).toContain(word);
    for (const block of (await editorBlocks(page)) as Block[]) expect(["paragraph", "heading"]).toContain(block.type);
  });
});

test.describe("the structure of pasted HTML", () => {
  test("headings, lists, styles, links, and a table with a merged cell go in, and the saved file parses", async ({ page, server }) => {
    const name = await openNew(page, server);
    await paste(page, {
      "text/html":
        '<h2>Title</h2><p>one <b>bold</b> <i>it</i> <a href="https://docs.example/x">link</a></p><ul><li>a</li><li>b</li></ul><ol><li>n</li></ol>' +
        '<table><tr><td colspan="2">wide</td></tr><tr><td>c</td><td>d</td></tr></table>',
    });
    await expect.poll(async () => (await blocksOfType(page, "table")).length).toBe(1);
    const types = ((await editorBlocks(page)) as Block[]).map((block) => block.type);
    expect(types).toEqual(expect.arrayContaining(["heading", "bulletListItem", "numberedListItem", "table"]));
    const json = JSON.stringify(await editorBlocks(page));
    expect(json).toContain('"bold":true');
    expect(json).toContain("https://docs.example/x");
    expect(json).toContain('"colspan":2');
    await waitServerHolds(page);
    await waitForHostDocument(server, name, (json) => json.includes('"colspan":2'));
  });

  test("a paste that would pass the count limits is refused with the notice, and the document stays as it was", async ({ page, server }) => {
    await openNew(page, server);
    await page.keyboard.type("keep");
    const before = JSON.stringify(await editorBlocks(page));
    await paste(page, { "text/html": "<p>x</p>".repeat(17_010) });
    await expect(notice(page, "paste-refused")).toBeVisible();
    expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  });
});

test.describe("images in pasted content", () => {
  const PNG = pngBytes([5, 90, 180]);
  const dataUrl = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;

  test("an image with an address on another server is dropped with one notice, and no request goes out", async ({ page, server }) => {
    const problems = await problemsOf(page);
    await openNew(page, server);
    await paste(page, {
      "text/html": '<p>text</p><img src="https://remote.example/a.png"><img src="http://127.0.0.1:1/b.png"><img src="blob:http://127.0.0.1/x"><img src="https://docs.example/media/c.png">',
      "text/plain": "text",
    });
    await expect(notice(page, "image-dropped-remote")).toBeVisible();
    expect(await imageBlocks(page)).toEqual([]);
    expect(((await editorBlocks(page)) as Block[]).map(textOf).join(" ")).toContain("text");
    await page.waitForTimeout(500);
    expect(await problems.violations(), "no request goes out and the policy blocks nothing").toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("an image data address becomes an upload: an asset in the archive, and an image that shows", async ({ page, server }) => {
    const problems = await problemsOf(page);
    const name = await openNew(page, server);
    await paste(page, { "text/html": `<p>before</p><img src="${dataUrl}" alt="photo">` });
    await expect.poll(async () => (await imageBlocks(page)).length).toBe(1);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    const [block] = await imageBlocks(page);
    expect(block!.props.url).toMatch(/^asset:[0-9a-f]{32}$/);
    await waitServerHolds(page);
    const archive = await waitForHostArchive(server, name, (bytes) => assetEntries(bytes).length === 1, 15_000);
    const entry = assetEntries(archive)[0]!;
    expect(Buffer.from(archiveEntries(archive)[entry]!).equals(Buffer.from(PNG))).toBe(true);
    expect(await problems.violations()).toEqual([]);
    expect(problems.errors).toEqual([]);
  });

  test("a copy of an image holds no token and no blob address, and a paste in the same file keeps the asset", async ({ page, server }) => {
    const problems = await problemsOf(page);
    const name = await openNew(page, server);
    await page.keyboard.type("intro");
    await page.keyboard.press("Enter");
    await pasteWithFiles(page, {}, [{ name: "a.png", type: "image/png", bytes: PNG }]);
    await expect.poll(async () => (await shownImages(page))[0]?.width ?? 0).toBeGreaterThan(0);
    const [block] = await imageBlocks(page);
    const url = block!.props.url;
    // A click on the picture selects the image block.
    await editorLocator(page).locator("img.bn-visual-media").click();
    const copied = await page.evaluate(() => {
      const transfer = new DataTransfer();
      const event = new ClipboardEvent("copy", { clipboardData: transfer, bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: transfer });
      document.querySelector(".bn-editor")!.dispatchEvent(event);
      const data: Record<string, string> = {};
      for (const type of transfer.types) data[type] = transfer.getData(type);
      const token = (JSON.parse(document.getElementById("mw-config")!.textContent!) as { sessionToken: string }).sessionToken;
      return { data, token };
    });
    expect(Object.keys(copied.data)).toEqual(expect.arrayContaining(["text/html"]));
    for (const [type, value] of Object.entries(copied.data)) {
      expect(value, type).not.toContain("blob:");
      expect(value, type).not.toContain(copied.token);
      expect(value, type).not.toMatch(/bearer/i);
    }
    expect(copied.data["text/html"]).toContain(url);
    // The same clipboard pasted at the end of the same file: the server holds the asset, so the second block stays.
    await editorLocator(page).locator(".bn-block-content").last().click();
    await paste(page, copied.data);
    await expect.poll(async () => (await imageBlocks(page)).length).toBe(2);
    expect((await imageBlocks(page)).map((b) => b.props.url)).toEqual([url, url]);
    await waitServerHolds(page);
    const two = await waitForHostArchive(server, name, (bytes) => parsedBlocks(documentOfHost(bytes)).filter((b) => b.type === "image").length === 2);
    expect(assetEntries(two)).toHaveLength(1);

    // The same clipboard pasted in another file: its server does not hold the asset, so the image is dropped with the notice.
    const other = await openNewIn(page, server);
    await paste(page, copied.data);
    await expect(notice(page, "image-dropped")).toBeVisible();
    expect(await imageBlocks(page)).toEqual([]);
    void other;
    expect(await problems.violations()).toEqual([]);
  });
});

async function openNewIn(page: Page, server: Parameters<typeof openFile>[1]) {
  const name = newName("paste-other");
  await server.putFile(name, new Uint8Array());
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await editorLocator(page).locator(".bn-block-content").first().click();
  return name;
}

test.describe("the other clipboard shapes", () => {
  test("a pasted plain div, section, and form give paragraphs and no callout", async ({ page, server }) => {
    await openNew(page, server);
    await paste(page, { "text/html": "<div>plain div</div><section>sec</section><form>formtext</form><h2>head</h2><p>para</p>" });
    await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map(textOf).join(" ")).toContain("formtext");
    const blocks = (await editorBlocks(page)) as Block[];
    expect(blocks.map((block) => block.type)).not.toContain("callout");
    expect(blocks.map(textOf).join(" ")).toContain("plain div");
    expect(blocks.map(textOf).join(" ")).toContain("sec");
    expect(blocks.map((block) => block.type)).toContain("heading");
  });

  test("Markdown text goes in as plain lines, with no heading and no link", async ({ page, server }) => {
    await openNew(page, server);
    await paste(page, { "text/plain": "# Title\n\n- item\n[x](https://remote.example/x)" });
    await expect.poll(async () => ((await editorBlocks(page)) as Block[]).length).toBeGreaterThan(2);
    const blocks = (await editorBlocks(page)) as Block[];
    expect(blocks.map((block) => block.type).every((type) => type === "paragraph")).toBe(true);
    expect(blocks.map(textOf)).toEqual(["# Title", "- item", "[x](https://remote.example/x)"]);
  });

  test("a paste of plain text at the end of a block gives one paragraph for each line", async ({ page, server }) => {
    await tune(page);
    const name = newName("paste-keep");
    const bytes = docsHostBytes(documentText([{ type: "paragraph", content: [{ type: "text", text: "a" }] }]), {});
    await server.putFile(name, bytes);
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("End");
    await paste(page, { "text/plain": " more\nnext" });
    await expect.poll(async () => ((await editorBlocks(page)) as Block[]).map(textOf)).toEqual(["a", " more", "next"]);
  });
});
