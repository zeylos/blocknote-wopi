import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { editorLocator, openFile, pasteItems, status, tune, uniqueName, waitEditable, waitSelectionSynced, waitServerHolds } from "./helpers";
import { caretInLine, expectHostBytes, lineTexts } from "./txtHelpers";

type Server = Parameters<typeof openFile>[1];

async function start(page: Page, server: Server, text: string, ext = "txt"): Promise<string> {
  await tune(page);
  const name = uniqueName("txt-clip", ext);
  await server.putFile(name, text);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  return name;
}

/** Sends a copy or cut event with a synthetic clipboard to the editor, and returns what the page put on it. */
async function clipboardEvent(page: Page, type: "copy" | "cut"): Promise<{ items: Record<string, string>; prevented: boolean }> {
  return page.evaluate((kind) => {
    const transfer = new DataTransfer();
    const event = new ClipboardEvent(kind, { clipboardData: transfer, bubbles: true, cancelable: true });
    // Firefox gives a synthetic event an empty copy of the data, so the event gets the real one.
    Object.defineProperty(event, "clipboardData", { value: transfer });
    document.querySelector(".bn-editor")!.dispatchEvent(event);
    const items: Record<string, string> = {};
    for (const item of transfer.types) items[item] = transfer.getData(item);
    return { items, prevented: event.defaultPrevented };
  }, type);
}

const selectLines = async (page: Page, line: number, offset: "start" | "end" | number, keys: string[]) => {
  await caretInLine(page, line, offset);
  for (const key of keys) await page.keyboard.press(key);
  await waitSelectionSynced(page);
};

const MARKUP_TEXT = "a*b_c [x](y) <b>\n  two\tsp  \n# h\n1. x\n\\back\n";

test.describe("cut and paste keep the bytes", () => {
  test("cut of 5 lines of Markdown-like text, paste, same bytes", async ({ page, server }) => {
    const name = await start(page, server, MARKUP_TEXT);
    await selectLines(page, 0, "start", Array(5).fill("Shift+ArrowDown"));
    const { items } = await clipboardEvent(page, "cut");
    expect(items).toEqual({ "text/plain": MARKUP_TEXT.slice(0, -1) });
    expect(await lineTexts(page)).toEqual([""]);
    await pasteItems(page, items);
    expect(await lineTexts(page)).toEqual(MARKUP_TEXT.slice(0, -1).split("\n"));
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, MARKUP_TEXT);
  });

  test("the same cut and paste with the real keys and the real clipboard (Chromium)", async ({ page, server, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright grants the clipboard permissions only in Chromium.");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const name = await start(page, server, MARKUP_TEXT);
    await selectLines(page, 0, "start", Array(5).fill("Shift+ArrowDown"));
    await page.keyboard.press("ControlOrMeta+x");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(MARKUP_TEXT.slice(0, -1));
    expect(await lineTexts(page)).toEqual([""]);
    await page.keyboard.press("ControlOrMeta+v");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, MARKUP_TEXT);
  });

  test("select all, cut, paste", async ({ page, server }) => {
    const input = "  one\t \n\ntwo <b> \\ *\n\tthree\n";
    const name = await start(page, server, input);
    await caretInLine(page, 1);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+a");
    await waitSelectionSynced(page);
    const { items } = await clipboardEvent(page, "cut");
    expect(items).toEqual({ "text/plain": input.slice(0, -1) });
    expect(await lineTexts(page)).toEqual([""]);
    await pasteItems(page, items);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, input);
  });

  test("a line with tabs and outer spaces", async ({ page, server }) => {
    const name = await start(page, server, "x\n \t a \t \nz\n");
    await selectLines(page, 1, "start", ["Shift+End"]);
    const { items } = await clipboardEvent(page, "cut");
    expect(items).toEqual({ "text/plain": " \t a \t " });
    await caretInLine(page, 1, "start");
    await pasteItems(page, items);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "x\n \t a \t \nz\n");
  });

  test("a line with NUL and U+0001 survives the synthetic clipboard", async ({ page, server }) => {
    const name = await start(page, server, "a\u0000b\u0001c\nd\n");
    await selectLines(page, 0, "start", ["Shift+End"]);
    const { items } = await clipboardEvent(page, "cut");
    expect(items).toEqual({ "text/plain": "a\u0000b\u0001c" });
    await caretInLine(page, 1);
    await pasteItems(page, { "text/plain": "\n" + items["text/plain"] });
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "\nd\na\u0000b\u0001c\n");
  });

  test("a cut is one undo step and Ctrl+Z gives the bytes back", async ({ page, server }) => {
    const input = "one\ntwo\nthree\n";
    const name = await start(page, server, input);
    await selectLines(page, 0, 1, ["Shift+ArrowDown", "Shift+ArrowDown"]);
    await clipboardEvent(page, "cut");
    expect(await lineTexts(page)).toEqual(["ohree"]);
    await page.keyboard.press("ControlOrMeta+z");
    expect(await lineTexts(page)).toEqual(["one", "two", "three"]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    expect(await lineTexts(page)).toEqual(["ohree"]);
    await page.keyboard.press("ControlOrMeta+z");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, input);
  });
});

test.describe("copy puts the exact text on text/plain and nothing else", () => {
  const cases: [string, string, number, "start" | "end" | number, string[], string][] = [
    ["a part of one line", "a*b_c [x](y) <b>\n", 0, 2, ["Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight"], "b_c "],
    ["two lines, from the middle to the middle", "one\ntwo\nthree\n", 0, 1, ["Shift+ArrowDown", "Shift+ArrowRight"], "ne\ntw"],
    ["an empty line between two lines", "a\n\nb\n", 0, "end", ["Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight"], "\n\nb"],
    ["a line with a less-than sign, a backslash, and a star", "x\n<y> \\ *z*\n", 1, "start", ["Shift+End"], "<y> \\ *z*"],
  ];
  for (const [label, input, line, offset, keys, expected] of cases) {
    test(label, async ({ page, server }) => {
      await start(page, server, input);
      await selectLines(page, line, offset, keys);
      const { items, prevented } = await clipboardEvent(page, "copy");
      expect(prevented).toBe(true);
      expect(items).toEqual({ "text/plain": expected });
      expect((await status(page)).localUpdates).toBe(0);
    });
  }

  test("an empty selection leaves the default of the browser", async ({ page, server }) => {
    await start(page, server, "abc\n");
    await caretInLine(page, 0, 1);
    const { items, prevented } = await clipboardEvent(page, "copy");
    expect(prevented).toBe(false);
    expect(items).toEqual({});
  });
});

test.describe("the real clipboard keeps a NUL (Chromium)", () => {
  test("copy and paste with the real clipboard keep NUL and U+0001", async ({ page, server, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright grants the clipboard permissions only in Chromium.");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const name = await start(page, server, "a\u0000b\u0001c\nd\n");
    await selectLines(page, 0, "start", ["Shift+End"]);
    await page.keyboard.press("ControlOrMeta+c");
    const real = await page.evaluate(() => navigator.clipboard.readText());
    test.info().annotations.push({ type: "real clipboard", description: JSON.stringify(real) });
    await caretInLine(page, 1);
    await page.keyboard.press("Enter");
    await page.keyboard.press("ControlOrMeta+v");
    await waitServerHolds(page);
    await page.close();
    expect(JSON.stringify(real)).toBe(JSON.stringify("a\u0000b\u0001c"));
    await expectHostBytes(server, name, "a\u0000b\u0001c\nd\na\u0000b\u0001c\n");
  });
});

test.describe("the Markdown profile is not changed", () => {
  test("copy in a .md file still puts Markdown on text/plain and HTML on text/html", async ({ page, server }) => {
    await start(page, server, "# Title\n\nsome **bold** text\n", "md");
    await editorLocator(page).locator(".bn-block-content").first().click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+a");
    await waitSelectionSynced(page);
    const { items } = await clipboardEvent(page, "copy");
    expect(items["text/plain"]).toContain("# Title");
    expect(items["text/plain"]).toContain("**bold**");
    expect(items["text/html"]).toContain("<strong>");
    expect(items["blocknote/html"]).toBeDefined();
  });
});

test.describe("a drag of selected text inside the editor", () => {
  test("puts the exact text on the drag data, moves the text, and keeps the bytes", async ({ page, server }) => {
    const name = await start(page, server, "a<b *c*\nsecond\nthird\n");
    await page.evaluate(() => {
      const w = window as unknown as { __drag?: Record<string, string> };
      document.addEventListener("dragstart", (event) => {
        const data = event.dataTransfer!;
        w.__drag = Object.fromEntries(data.types.map((type) => [type, data.getData(type)]));
      });
    });
    await selectLines(page, 0, "start", ["Shift+End"]);
    const blocks = editorLocator(page).locator(".bn-block-content");
    const from = await blocks.nth(0).boundingBox();
    const to = await blocks.nth(2).boundingBox();
    await page.mouse.move(from!.x + 20, from!.y + from!.height / 2);
    await page.mouse.down();
    await page.mouse.move(from!.x + 30, from!.y + from!.height / 2 + 6, { steps: 4 });
    await page.mouse.move(to!.x + to!.width - 4, to!.y + to!.height / 2, { steps: 8 });
    await page.mouse.up();
    const drag = await page.evaluate(() => (window as unknown as { __drag?: Record<string, string> }).__drag);
    expect(drag?.["text/plain"]).toBe("a<b *c*");
    expect(Object.keys(drag ?? {})).toEqual(["text/plain"]);
    expect(await lineTexts(page)).toEqual(["", "second", "thirda<b *c*"]);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "\nsecond\nthirda<b *c*\n");
  });
});

test.describe("a reader with no writer in the room", () => {
  const FILE = "a*b <c>\n  two\t\n\\x\n";

  async function openAsReader(page: Page, server: Server): Promise<void> {
    await tune(page);
    const name = uniqueName("txt-clip-reader", "txt");
    await server.putFile(name, FILE);
    await openFile(page, server, "bob", name);
    await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
    await expect(editorLocator(page).locator(".bn-block-content")).toHaveCount(3);
  }

  // The view of a reader has no hook of the editor, so the test selects the three lines with the mouse.
  async function selectThreeLines(page: Page): Promise<void> {
    const blocks = editorLocator(page).locator(".bn-block-content");
    const first = await blocks.nth(0).boundingBox();
    const last = await blocks.nth(2).boundingBox();
    await page.mouse.move(first!.x + 1, first!.y + first!.height / 2);
    await page.mouse.down();
    await page.mouse.move(last!.x + last!.width / 2, last!.y + last!.height / 2, { steps: 6 });
    await page.mouse.move(last!.x + last!.width + 40, last!.y + last!.height / 2, { steps: 2 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("x");
  }

  test("a copy gives the exact text and no other type", async ({ page, server }) => {
    await openAsReader(page, server);
    await selectThreeLines(page);
    const { items } = await clipboardEvent(page, "copy");
    expect(items).toEqual({ "text/plain": "a*b <c>\n  two\t\n\\x" });
  });

  test("the real clipboard gets the exact text and no other type (Chromium)", async ({ page, server, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright grants the clipboard permissions only in Chromium.");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openAsReader(page, server);
    await selectThreeLines(page);
    await page.keyboard.press("ControlOrMeta+c");
    const read = await page.evaluate(async () => {
      const out: Record<string, string> = {};
      for (const item of await navigator.clipboard.read()) {
        for (const type of item.types) out[type] = await (await item.getType(type)).text();
      }
      return out;
    });
    expect(read).toEqual({ "text/plain": "a*b <c>\n  two\t\n\\x" });
  });
});
