import { expect, test } from "./fixtures";
import { editorBlocks, editorLocator, newPage, openFile, pasteItems, pasteTimed, status, tune, uniqueName, waitEditable, waitReady, waitSelectionSynced, waitServerHolds } from "./helpers";
import { caretInLine, expectHostBytes, lineTexts } from "./txtHelpers";

async function start(page: import("@playwright/test").Page, server: Parameters<typeof openFile>[1], text: string | Uint8Array, user: "alice" | "bob" | "carol" = "alice") {
  await tune(page);
  const name = uniqueName("txt", "txt");
  await server.putFile(name, text);
  await openFile(page, server, user, name);
  await waitEditable(page);
  return name;
}

const types = async (page: import("@playwright/test").Page) => ((await editorBlocks(page)) as { type: string }[]).map((b) => b.type);

test.describe("an edit changes only its own line", () => {
  const cases: [string, string, number, string][] = [
    ["an LF file", "one\ntwo\nthree\n", 1, "one\ntwo X\nthree\n"],
    ["a CRLF file", "one\r\ntwo\r\nthree\r\n", 1, "one\r\ntwo X\r\nthree\r\n"],
    ["a CR file", "one\rtwo\rthree\r", 1, "one\rtwo X\rthree\r"],
    ["a mixed file", "one\r\ntwo\nthree\r\nfour\n", 2, "one\r\ntwo\nthree X\r\nfour\n"],
    ["a file with a byte order mark", "﻿one\ntwo\n", 1, "﻿one\ntwo X\n"],
    ["a file with no final newline", "one\ntwo", 1, "one\ntwo X"],
    ["a file with tabs and outer spaces", "\tone  \n  two\t\n", 1, "\tone  \n  two\t X\n"],
  ];
  for (const [label, original, line, expected] of cases) {
    test(label, async ({ page, server }) => {
      const name = await start(page, server, original);
      await caretInLine(page, line);
      await page.keyboard.type(" X");
      await waitServerHolds(page);
      await page.close();
      await expectHostBytes(server, name, expected);
    });
  }
});

test.describe("keys", () => {
  test("Enter in the middle of a line splits it, and a CRLF file keeps its line end", async ({ page, server }) => {
    const name = await start(page, server, "abcd\r\nef\r\n");
    await caretInLine(page, 0, 2);
    await page.keyboard.press("Enter");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "ab\r\ncd\r\nef\r\n");
  });

  test("Backspace at the start of a line joins it with the line before", async ({ page, server }) => {
    const name = await start(page, server, "ab\ncd\nef\n");
    await caretInLine(page, 1, "start");
    await page.keyboard.press("Backspace");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "abcd\nef\n");
  });

  test("Enter at the end of the last line and a typed line add a line", async ({ page, server }) => {
    const name = await start(page, server, "a\nb\n");
    await caretInLine(page, 1);
    await page.keyboard.press("Enter");
    await page.keyboard.type("c");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "a\nb\nc\n");
  });

  test("Shift+Enter splits the block like Enter and makes no hard break", async ({ page, server }) => {
    const name = await start(page, server, "abcd\nef\n");
    await caretInLine(page, 0, 2);
    await page.keyboard.press("Shift+Enter");
    expect(await lineTexts(page)).toEqual(["ab", "cd", "ef"]);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "ab\ncd\nef\n");
  });

  test("Markdown marks and addresses stay literal text", async ({ page, server }) => {
    const literals = ["# title", "- item", "**bold**", "1. one", "> quote", "`code`", "www.example.com", "https://example.com", "me@example.com"];
    const name = await start(page, server, "x\n");
    await caretInLine(page, 0);
    for (const text of literals) {
      await page.keyboard.press("Enter");
      await page.keyboard.type(text);
    }
    expect(await lineTexts(page)).toEqual(["x", ...literals]);
    expect(await types(page)).toEqual(Array(literals.length + 1).fill("paragraph"));
    await expect(editorLocator(page).locator("a, strong, b, em, i, code, ul, ol, h1, blockquote")).toHaveCount(0);
    await page.keyboard.press("Enter");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, `x\n${literals.join("\n")}\n\n`);
  });

  test("Ctrl+B, Ctrl+I, Ctrl+U, and Ctrl+K change nothing", async ({ page, server }) => {
    const name = await start(page, server, "bold me\n");
    await caretInLine(page, 0, "start");
    await page.keyboard.press("Shift+End");
    for (const key of ["b", "i", "u", "k", "e"]) await page.keyboard.press(`ControlOrMeta+${key}`);
    await page.keyboard.press("ControlOrMeta+Shift+x");
    await page.waitForTimeout(500);
    expect((await status(page)).localUpdates).toBe(0);
    await expect(editorLocator(page).locator("a, strong, b, em, i, u, s, code")).toHaveCount(0);
    expect(await lineTexts(page)).toEqual(["bold me"]);
    await expect(page.locator(".bn-formatting-toolbar, .bn-link-toolbar")).toHaveCount(0);
    expect((await server.fakeState(name)).putCount).toBe(0);
  });

  test("Tab inserts a tab character and indents no block", async ({ page, server }) => {
    const name = await start(page, server, "one\ntwo\n");
    await caretInLine(page, 1, 1);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(editorLocator(page)).toBeFocused();
    expect(await lineTexts(page)).toEqual(["one", "t\t\two"]);
    await caretInLine(page, 0, "start");
    await page.keyboard.press("Tab");
    expect(await lineTexts(page)).toEqual(["\tone", "t\t\two"]);
    expect(((await editorBlocks(page)) as { children: unknown[] }[]).every((b) => b.children.length === 0)).toBe(true);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "\tone\nt\t\two\n");
  });

  test("Tab with a selection and Shift+Tab change nothing", async ({ page, server }) => {
    await start(page, server, "one\ntwo\n");
    await caretInLine(page, 1, "start");
    await page.keyboard.press("Shift+End");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await page.waitForTimeout(400);
    expect(await lineTexts(page)).toEqual(["one", "two"]);
    expect((await status(page)).localUpdates).toBe(0);
  });
});

test.describe("menus", () => {
  test("no formatting toolbar, slash menu, side menu, or link toolbar", async ({ page, server }) => {
    await start(page, server, "some text here\nsecond line\n");
    const first = editorLocator(page).locator(".bn-block-content").first();
    await first.dblclick();
    await page.keyboard.press("Shift+End");
    await page.waitForTimeout(600);
    await expect(page.locator(".bn-formatting-toolbar")).toHaveCount(0);
    await caretInLine(page, 1);
    await page.keyboard.type(" /");
    await page.waitForTimeout(600);
    await expect(page.locator(".bn-suggestion-menu")).toHaveCount(0);
    await first.hover();
    await page.mouse.move(60, 120);
    await first.hover({ position: { x: 20, y: 6 } });
    await page.waitForTimeout(600);
    await expect(page.locator(".bn-side-menu, .bn-drag-handle")).toHaveCount(0);
    await expect(page.locator(".bn-link-toolbar, .bn-file-panel")).toHaveCount(0);
    expect(await lineTexts(page)).toEqual(["some text here", "second line /"]);
  });
});

test.describe("the view", () => {
  test("shows tabs, leading spaces, and trailing spaces as the file has them, in a monospace font with no placeholder", async ({ page, server }) => {
    await start(page, server, "\tTab\n    four\ntrail   \n\n");
    const editor = editorLocator(page);
    const style = await editor.locator(".bn-inline-content").first().evaluate((el) => {
      const css = getComputedStyle(el);
      return { white: css.whiteSpace, tab: css.tabSize, font: css.fontFamily };
    });
    expect(style.white).toBe("pre-wrap");
    expect(style.tab).toBe("8");
    expect(style.font).toMatch(/mono|Consolas|Menlo/i);
    const widths = await editor.locator(".bn-inline-content").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    expect(widths[0]).toBeGreaterThan(widths[1]! * 0.9);
    const pre = await editor.locator(".bn-inline-content").nth(2).evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width;
    });
    const plain = await editor.locator(".bn-inline-content").nth(0).evaluate((el) => el.getBoundingClientRect().width);
    expect(pre).toBeGreaterThan(plain * 0.5);
    await caretInLine(page, 3);
    const placeholder = await editor.locator(".bn-block-content").nth(3).evaluate((el) => getComputedStyle(el, "::after").content);
    expect(["none", "normal", '""']).toContain(placeholder);
  });

  test("an empty file shows no placeholder", async ({ page, server }) => {
    await start(page, server, "");
    const content = await editorLocator(page).locator(".bn-block-content").first().evaluate((el) => getComputedStyle(el, "::after").content);
    expect(["none", "normal", '""']).toContain(content);
  });

  test("no check notice shows for a .txt file", async ({ page, server }) => {
    await start(page, server, "one\r\ntwo\n\tthree\n");
    await page.waitForTimeout(500);
    await expect(page.locator('[data-testid^="notice"]')).toHaveCount(0);
  });
});

test.describe("paste", () => {
  test("multi-line plain text keeps empty lines, outer spaces, and tabs", async ({ page, server }) => {
    const name = await start(page, server, "one\ntwo\n");
    await caretInLine(page, 1, "start");
    await pasteItems(page, { "text/plain": "  a  \n\n\tb" });
    expect(await lineTexts(page)).toEqual(["one", "  a  ", "", "\tbtwo"]);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "one\n  a  \n\n\tbtwo\n");
  });

  test("a CRLF clipboard splits lines and no CR goes into the text", async ({ page, server }) => {
    const name = await start(page, server, "one\ntwo\n");
    await caretInLine(page, 0);
    await pasteItems(page, { "text/plain": "x\r\ny\r\n\r\nz\r" });
    expect(await lineTexts(page)).toEqual(["onex", "y", "", "z", "", "two"]);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "onex\ny\n\nz\n\ntwo\n");
  });

  test("an HTML clipboard goes in as its text, one paragraph for each line", async ({ page, server }) => {
    const name = await start(page, server, "one\n");
    await caretInLine(page, 0);
    await pasteItems(page, { "text/html": "<h1>T</h1><p>a <b>b</b> <a href='https://example.com'>c</a></p><ul><li>d</li></ul>" });
    expect(await lineTexts(page)).toEqual(["oneT", "a b c", "d"]);
    expect(await types(page)).toEqual(["paragraph", "paragraph", "paragraph"]);
    await expect(editorLocator(page).locator("a, strong, ul, h1")).toHaveCount(0);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "oneT\na b c\nd\n");
  });

  test("a Markdown looking text and a Markdown clipboard stay literal", async ({ page, server }) => {
    const name = await start(page, server, "one\n");
    await caretInLine(page, 0);
    const md = "# T\n\n- a\n| x | y |\n|---|---|\n[l](https://example.com)\n```\ncode\n```";
    await pasteItems(page, { "text/plain": md, "text/markdown": md });
    expect(await lineTexts(page)).toEqual(["one# T", "", "- a", "| x | y |", "|---|---|", "[l](https://example.com)", "```", "code", "```"]);
    expect((await types(page)).every((t) => t === "paragraph")).toBe(true);
    await expect(editorLocator(page).locator("a, table, pre, h1, ul")).toHaveCount(0);
    await expect(page.locator('[data-testid^="notice-paste"]')).toHaveCount(0);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, `one${md}\n`);
  });

  test("a clipboard with only a Markdown text goes in as text", async ({ page, server }) => {
    await start(page, server, "\n");
    await pasteItems(page, { "text/markdown": "# T\n- a" });
    expect(await lineTexts(page)).toEqual(["# T", "- a"]);
  });

  test("a dropped file and a pasted file insert nothing and show the notice", async ({ page, server }) => {
    await start(page, server, "text\n");
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([137, 80, 78, 71])], "x.png", { type: "image/png" }));
      const target = document.querySelector(".bn-editor")!;
      target.dispatchEvent(new DragEvent("dragover", { dataTransfer: data, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId("notice-media-dropped")).toBeVisible();
    await page.getByTestId("media-close").click();
    await pasteItems(page, {}, true);
    await expect(page.getByTestId("notice-media-dropped")).toBeVisible();
    await page.waitForTimeout(500);
    expect(await lineTexts(page)).toEqual(["text"]);
    expect((await status(page)).localUpdates).toBe(0);
  });

  test("a text above the line limit is refused and nothing goes in", async ({ page, server }) => {
    await start(page, server, "keep\n");
    await caretInLine(page, 0);
    await pasteItems(page, { "text/plain": "x\n".repeat(17_001) });
    await expect(page.getByTestId("notice-paste-refused")).toBeVisible();
    expect(await lineTexts(page)).toEqual(["keep"]);
  });

  test("a paste of 3000 lines goes in and reaches the file", async ({ page, server }) => {
    test.setTimeout(60_000);
    const name = await start(page, server, "keep\n");
    await caretInLine(page, 0, "start");
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    await pasteItems(page, { "text/plain": `${lines.join("\n")}\n` });
    await expect.poll(async () => (await lineTexts(page)).length, { timeout: 20_000 }).toBe(3001);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, `${lines.join("\n")}\nkeep\n`);
  });
});

test.describe("a large paste", () => {
  test("a paste of 16 000 lines goes in as one fast step and reaches the file", async ({ page, server }) => {
    test.setTimeout(150_000);
    const name = await start(page, server, "keep\n");
    await caretInLine(page, 0, "start");
    const lines = Array.from({ length: 16_000 }, (_, i) => `line ${i}`);
    // The loop with one split for each line needs 83 s here. The limit is generous, so that a slow machine passes.
    const ms = await pasteTimed(page, { "text/plain": `${lines.join("\n")}\n` });
    expect(ms).toBeLessThan(30_000);
    expect((await lineTexts(page)).length).toBe(16_001);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, `${lines.join("\n")}\nkeep\n`);
  });
});

test.describe("no emoji picker and no other floating control", () => {
  test("a typed colon word and Enter keep the text and split the line", async ({ page, server }) => {
    const name = await start(page, server, "x\n");
    await caretInLine(page, 0);
    await page.keyboard.type(" :smile");
    await page.waitForTimeout(400);
    await expect(page.locator(".bn-suggestion-menu, .bn-grid-suggestion-menu, em-emoji-picker")).toHaveCount(0);
    await page.keyboard.press("Enter");
    expect(await lineTexts(page)).toEqual(["x :smile", ""]);
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, "x :smile\n\n");
  });
});

test.describe("text direction", () => {
  test("a right-to-left line shows right to left and a left-to-right line does not change", async ({ page, server }) => {
    await start(page, server, "אבג דהו\nabc def\n");
    const measure = (index: number) =>
      editorLocator(page).locator(".bn-inline-content").nth(index).evaluate((el) => {
        const text = el.firstChild as Text;
        const box = el.getBoundingClientRect();
        const at = (offset: number) => {
          const range = document.createRange();
          range.setStart(text, offset);
          range.setEnd(text, offset + 1);
          return range.getBoundingClientRect();
        };
        return { first: at(0).left, later: at(4).left, edgeLeft: at(0).left - box.left, edgeRight: box.right - at(0).right, bidi: getComputedStyle(el).unicodeBidi };
      });
    const hebrew = await measure(0);
    const latin = await measure(1);
    expect(hebrew.bidi).toBe("plaintext");
    expect(hebrew.first).toBeGreaterThan(hebrew.later);
    expect(hebrew.edgeRight).toBeLessThan(hebrew.edgeLeft);
    expect(latin.first).toBeLessThan(latin.later);
    expect(latin.edgeLeft).toBeLessThan(2);
  });
});

test.describe("select all and type", () => {
  test("keeps the final newline of the file, and select all and delete gives one line end", async ({ page, server }) => {
    const name = await start(page, server, "one\ntwo\n");
    await caretInLine(page, 0);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+a");
    await waitSelectionSynced(page);
    await page.keyboard.type("Z");
    await waitServerHolds(page);
    await expectHostBytes(server, name, "Z\n");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+a");
    await waitSelectionSynced(page);
    await page.keyboard.press("Delete");
    await expectHostBytes(server, name, "\n");
    await page.close();
  });
});

test.describe("the French notice", () => {
  test("a French browser shows the French refusal for a text above the line limit", async ({ browser, server }) => {
    const context = await browser.newContext({ locale: "fr-FR" });
    await tune(context);
    const page = await context.newPage();
    const name = uniqueName("txt-fr", "txt");
    await server.putFile(name, "keep\n");
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await caretInLine(page, 0);
    await pasteItems(page, { "text/plain": "x\n".repeat(17_001) });
    await expect(page.getByTestId("notice-paste-refused")).toContainText("trop grand pour ce fichier");
    await expect(editorLocator(page)).toHaveAttribute("aria-describedby", "text-editor-help");
    await expect(page.locator("#text-editor-help")).toContainText("Échap");
    await context.close();
  });
});

test.describe("control characters survive an edit, a paste, and a save", () => {
  const CONTROL = "a\u0000b\u0001c\u0008d\u000be\u000cf\u001bg\u007fh i j\u0085k﻿l";
  test("an edit of another line keeps them, and a paste adds them", async ({ page, server }) => {
    const name = await start(page, server, `${CONTROL}\nplain\n`);
    await caretInLine(page, 1);
    await page.keyboard.type(" X");
    await pasteItems(page, { "text/plain": `\u0000p\u0001q` });
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, `${CONTROL}\nplain X\u0000p\u0001q\n`);
  });

  test("an edit inside the line that holds them keeps them", async ({ page, server }) => {
    const name = await start(page, server, `${CONTROL}\nplain\n`);
    await caretInLine(page, 0);
    await page.keyboard.type("!");
    await caretInLine(page, 0, "start");
    await page.keyboard.type("?");
    await caretInLine(page, 0, 3);
    await page.keyboard.type("#");
    await waitServerHolds(page);
    await page.close();
    const expected = `?${CONTROL.slice(0, 2)}#${CONTROL.slice(2)}!\nplain\n`;
    await expectHostBytes(server, name, expected);
  });

  // The browser measurement of text that the editing path of the browser inserts (an IME or a drop). Firefox drops C0 characters there.
  test("text with control characters from the editing path of the browser", async ({ page, server, browserName }) => {
    const name = await start(page, server, "x\n");
    await caretInLine(page, 0);
    await page.keyboard.insertText("p\u0000q\u0001r");
    await waitServerHolds(page);
    await page.close();
    await expectHostBytes(server, name, browserName === "firefox" ? "xpqr\n" : "xp\u0000q\u0001r\n");
  });
});

test.describe("collaboration and the limits of the file", () => {
  test("two users edit one file and the file holds both edits", async ({ browser, server }) => {
    const name = uniqueName("txt-two", "txt");
    await server.putFile(name, "alpha\r\nbeta\r\n");
    const a = await newPage(browser);
    const c = await newPage(browser);
    await openFile(a.page, server, "alice", name);
    await openFile(c.page, server, "carol", name);
    await waitEditable(a.page);
    await waitEditable(c.page);
    await caretInLine(a.page, 0);
    await caretInLine(c.page, 1);
    await Promise.all([a.page.keyboard.type(" A1 A2 A3", { delay: 25 }), c.page.keyboard.type(" C1 C2 C3", { delay: 25 })]);
    await expect.poll(() => lineTexts(a.page)).toEqual(["alpha A1 A2 A3", "beta C1 C2 C3"]);
    await expect.poll(() => lineTexts(c.page)).toEqual(["alpha A1 A2 A3", "beta C1 C2 C3"]);
    await waitServerHolds(a.page);
    await waitServerHolds(c.page);
    await a.context.close();
    await c.context.close();
    await expectHostBytes(server, name, "alpha A1 A2 A3\r\nbeta C1 C2 C3\r\n");
  });

  test("a reader sees the live edit and cannot edit", async ({ browser, server }) => {
    const name = uniqueName("txt-reader", "txt");
    await server.putFile(name, "alpha\nbeta\n");
    const a = await newPage(browser);
    const b = await newPage(browser);
    await openFile(a.page, server, "alice", name);
    await waitEditable(a.page);
    await openFile(b.page, server, "bob", name);
    await expect(b.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
    await expect(editorLocator(b.page)).toHaveAttribute("contenteditable", "false");
    await caretInLine(a.page, 0);
    await a.page.keyboard.type(" live");
    await expect.poll(() => lineTexts(b.page)).toEqual(["alpha live", "beta"]);
    await editorLocator(b.page).locator(".bn-block-content").nth(1).click();
    await b.page.keyboard.type("nope");
    await b.page.keyboard.press("Tab");
    await b.page.keyboard.press("Enter");
    expect(await lineTexts(b.page)).toEqual(["alpha live", "beta"]);
    expect((await status(b.page)).localUpdates).toBe(0);
  });

  const refused: [string, Buffer][] = [
    ["a file above 256 KiB", Buffer.from(`${"a".repeat(1000)}\n`.repeat(263))],
    ["a Latin-1 file", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0a])],
    ["a UTF-16 file with a byte order mark", Buffer.from("﻿hello\nworld\n", "utf16le")],
  ];
  for (const [label, bytes] of refused) {
    test(`${label} opens as read-only text with the notice and no write`, async ({ page, server }) => {
      await tune(page);
      const name = uniqueName("txt-refused", "txt");
      await server.putFile(name, bytes);
      const before = await server.fakeState(name);
      await openFile(page, server, "alice", name);
      await expect(page.getByTestId("refused")).toBeVisible();
      await expect(page.getByTestId("refused-message")).toBeVisible();
      await expect(page.getByTestId("refused-text")).not.toBeEmpty();
      await expect(editorLocator(page)).toHaveCount(0);
      await page.waitForTimeout(600);
      await page.close();
      const after = await server.fakeState(name);
      expect(after.putCount).toBe(0);
      expect(after.hash).toBe(before.hash);
    });
  }

  test("a zero-byte file opens, takes text, saves, and shows the text after a reload", async ({ page, server }) => {
    const name = await start(page, server, "");
    await caretInLine(page, 0);
    await page.keyboard.type("first");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second");
    await waitServerHolds(page);
    await page.reload();
    await waitReady(page);
    await waitEditable(page);
    expect(await lineTexts(page)).toEqual(["first", "second"]);
    await page.close();
    await expectHostBytes(server, name, "first\nsecond");
  });
});
