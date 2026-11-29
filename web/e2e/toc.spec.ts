import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { assetFile, docsHostBytes, documentText, pngBytes, shownImages } from "./docsHelpers";
import { caretAtEnd, editorBlocks, editorLocator, newPage, openFile, tune, uniqueName, waitEditable } from "./helpers";

const text = (value: string) => [{ type: "text", text: value, styles: {} }];
const para = (i: number) => ({ type: "paragraph", content: text(`Paragraph ${i}. The quick brown fox jumps over the lazy dog, again and again and again.`) });
const head = (level: number, value: string) => ({ type: "heading", props: { level }, content: text(value) });

/** Three levels, with room between the headings so that each one can scroll to the top. */
function docsBlocks() {
  const blocks: unknown[] = [];
  const add = (level: number, title: string) => {
    blocks.push(head(level, title));
    for (let i = 0; i < 14; i++) blocks.push(para(i));
  };
  add(1, "Alpha plan");
  add(2, "Beta scope");
  add(3, "Gamma detail");
  add(1, "Delta wrap-up");
  blocks.push(head(4, "Too deep"));
  for (let i = 0; i < 30; i++) blocks.push(para(i));
  return blocks;
}

const MD = ["# Alpha plan", ...Array.from({ length: 14 }, (_, i) => `Paragraph ${i}. The quick brown fox jumps over the lazy dog, again and again.\n`), "## Beta scope", ...Array.from({ length: 14 }, (_, i) => `Line ${i}. The quick brown fox jumps over the lazy dog, again and again.\n`), "### Gamma detail", ...Array.from({ length: 30 }, (_, i) => `Tail ${i}. The quick brown fox jumps over the lazy dog, again and again.\n`)].join("\n\n");

const entries = (page: Page) => page.getByTestId("toc-entry");
const body = (page: Page) => page.getByTestId("body");

// A smooth scroll ends when the position stays the same for 20 frames, which is longer than the quiet time of the panel.
const scrollEnded = (page: Page) =>
  body(page).evaluate(
    (el) =>
      new Promise<void>((done) => {
        let last = -1;
        let still = 0;
        const tick = () => {
          still = el.scrollTop === last ? still + 1 : 0;
          last = el.scrollTop;
          if (still >= 20) done();
          else requestAnimationFrame(tick);
        };
        tick();
      }),
  );
const openPanel = async (page: Page) => {
  if ((await page.getByTestId("toc-toggle").getAttribute("aria-pressed")) !== "true") await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toBeVisible();
};
const headingTop = (page: Page, title: string) =>
  page.evaluate((wanted) => {
    const heading = [...document.querySelectorAll(".bn-block-content[data-content-type='heading']")].find((el) => el.textContent?.includes(wanted));
    const scroller = document.querySelector("[data-testid='body']")!;
    return heading!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, title);
const localUpdates = (page: Page) => page.evaluate(() => window.__blocknoteWopi!.client.status.localUpdates);
const selection = (page: Page) => page.evaluate(() => JSON.stringify(window.__blocknoteWopi!.editor!.prosemirrorState.selection.toJSON()));

async function putDocs(server: Parameters<typeof openFile>[1]) {
  const name = uniqueName("toc", "docs");
  await server.putFile(name, docsHostBytes(documentText(docsBlocks())));
  return name;
}

test.beforeEach(async ({ page }) => {
  await tune(page);
});

test("a docs file lists levels 1 to 3 and a click scrolls the heading to the top without a change of the document", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const name = await putDocs(server);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await page.getByTestId("toc-toggle").click();
  const panel = page.getByTestId("side-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Contents");
  await expect(page.getByTestId("toc")).toHaveAccessibleName("Headings of the document");
  await expect(entries(page)).toHaveText(["Alpha plan", "Beta scope", "Gamma detail", "Delta wrap-up"]);
  expect(await entries(page).evaluateAll((list) => list.map((el) => el.getAttribute("data-level")))).toEqual(["1", "2", "3", "1"]);
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.width).toBeGreaterThanOrEqual(260);
  expect(panelBox.width).toBeLessThanOrEqual(280);
  expect(panelBox.x + panelBox.width).toBeCloseTo(1280, 0);

  await caretAtEnd(page, "Paragraph 3");
  const before = JSON.stringify(await editorBlocks(page));
  const updates = await localUpdates(page);
  const caret = await selection(page);
  await entries(page).nth(2).click();
  await expect.poll(() => headingTop(page, "Gamma detail")).toBeLessThan(40);
  expect(await headingTop(page, "Gamma detail")).toBeGreaterThanOrEqual(0);
  await expect(entries(page).nth(2)).toHaveAttribute("aria-current", "location");
  expect(await selection(page)).toBe(caret);
  expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  expect(await localUpdates(page)).toBe(updates);
  const content = (await page.locator(".page").boundingBox())!;
  expect(content.x + content.width).toBeLessThanOrEqual(panelBox.x + 0.5);
  const centre = content.x + content.width / 2;
  expect(Math.abs(centre - panelBox.x / 2)).toBeLessThanOrEqual(2);
});

test("a Markdown file lists its headings and scrolls to one", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const name = uniqueName("toc-md");
  await server.putFile(name, MD);
  await openFile(page, server, "alice", name);
  await openPanel(page);
  await expect(entries(page)).toHaveText(["Alpha plan", "Beta scope", "Gamma detail"]);
  await entries(page).nth(1).click();
  await expect.poll(() => headingTop(page, "Beta scope")).toBeLessThan(40);
  await expect(entries(page).nth(1)).toHaveAttribute("aria-current", "location");
});

test("the panel stays in view when the document scrolls, and its close button closes it", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await openPanel(page);
  const before = (await page.getByTestId("side-panel").boundingBox())!;
  await body(page).evaluate((el) => (el.scrollTop = 1500));
  const after = (await page.getByTestId("side-panel").boundingBox())!;
  expect(after.y).toBe(before.y);
  await page.getByTestId("side-panel-close").click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await expect(page.getByTestId("toc-toggle")).toHaveAttribute("aria-pressed", "false");
});

test("typing a new heading adds an entry", async ({ page, server }) => {
  await openFile(page, server, "alice", await putDocs(server));
  await waitEditable(page);
  await openPanel(page);
  await expect(entries(page)).toHaveCount(4);
  await caretAtEnd(page, "Paragraph 3");
  await page.keyboard.press("Enter");
  await page.keyboard.type("## Fresh idea");
  await expect(entries(page)).toHaveCount(5);
  await expect(entries(page).filter({ hasText: "Fresh idea" })).toHaveAttribute("data-level", "2");
  await page.keyboard.type(" and more");
  await expect(entries(page).filter({ hasText: "Fresh idea and more" })).toHaveAttribute("title", /^Fresh idea and more/);
});

test("a heading that a second user adds shows in the list of the first user", async ({ browser, server }) => {
  const name = await putDocs(server);
  const alice = await newPage(browser);
  const carol = await newPage(browser);
  await openFile(alice.page, server, "alice", name);
  await openFile(carol.page, server, "carol", name);
  await waitEditable(carol.page);
  await openPanel(alice.page);
  await expect(entries(alice.page)).toHaveCount(4);
  await caretAtEnd(carol.page, "Paragraph 5");
  await carol.page.keyboard.press("Enter");
  await carol.page.keyboard.type("# From Carol");
  await expect(entries(alice.page)).toHaveCount(5);
  await expect(entries(alice.page).filter({ hasText: "From Carol" })).toHaveAttribute("data-level", "1");
  await carol.page.keyboard.type(" again");
  await expect(entries(alice.page).filter({ hasText: "From Carol again" })).toHaveCount(1);
  await alice.context.close();
  await carol.context.close();
});

test("the open state persists across a reload", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const name = await putDocs(server);
  await openFile(page, server, "alice", name);
  await openPanel(page);
  await page.reload();
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await expect(entries(page)).toHaveCount(4);
  await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("toc-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
});

test("a reader uses the panel and the reading view keeps it", async ({ browser, server }) => {
  const name = await putDocs(server);
  // A reader alone sees a local view with no editor, so a writer joins the room first.
  const writer = await newPage(browser);
  await openFile(writer.page, server, "alice", name);
  const bob = await newPage(browser);
  await bob.page.setViewportSize({ width: 1280, height: 800 });
  await openFile(bob.page, server, "bob", name);
  await openPanel(bob.page);
  await expect(entries(bob.page)).toHaveCount(4);
  await entries(bob.page).nth(3).click();
  await expect.poll(() => headingTop(bob.page, "Delta wrap-up")).toBeLessThan(40);
  await bob.context.close();
  await writer.context.close();

  const alice = await newPage(browser);
  await openFile(alice.page, server, "alice", name);
  await openPanel(alice.page);
  await alice.page.getByTestId("mode-toggle").click();
  await expect(editorLocator(alice.page)).toHaveAttribute("contenteditable", "false");
  await expect(entries(alice.page)).toHaveCount(4);
  await entries(alice.page).nth(1).click();
  await expect.poll(() => headingTop(alice.page, "Beta scope")).toBeLessThan(40);
  await alice.context.close();
});

test("a text file has no button and no panel, even when the stored state is open", async ({ page, server }) => {
  await page.addInitScript(() => localStorage.setItem("blocknote-wopi.panel", "toc"));
  const name = uniqueName("toc-txt", "txt");
  await server.putFile(name, "# not a heading\nline\n");
  await openFile(page, server, "alice", name);
  await expect(page.getByTestId("toc-toggle")).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
});

test("a document with no heading shows the empty text", async ({ page, server }) => {
  const name = uniqueName("toc-empty");
  await server.putFile(name, "Only text.\n");
  await openFile(page, server, "alice", name);
  await openPanel(page);
  await expect(page.getByTestId("toc-empty")).toHaveText("This document has no headings.");
  await expect(page.getByTestId("toc")).toHaveCount(0);
});

test("on a narrow window the panel starts closed, lies over the document, and closes after a click on an entry", async ({ page, server }) => {
  await page.addInitScript(() => localStorage.setItem("blocknote-wopi.panel", "toc"));
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await expect(page.getByTestId("toc-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await page.getByTestId("toc-toggle").click();
  const panel = page.getByTestId("side-panel");
  await expect(panel).toBeVisible();
  await expect.poll(async () => { const b = (await panel.boundingBox())!; return b.x + b.width; }).toBeCloseTo(600, 0);
  const box = (await panel.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(600 * 0.85 + 0.5);
  const bar = (await page.locator(".shell-header").boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(bar.y + bar.height - 0.5);
  const pageBox = (await page.locator(".page").boundingBox())!;
  expect(pageBox.x + pageBox.width).toBeGreaterThan(box.x);
  await entries(page).nth(1).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(() => headingTop(page, "Beta scope")).toBeLessThan(40);
  expect(await page.evaluate(() => localStorage.getItem("blocknote-wopi.panel"))).toBe("toc");

  await page.getByTestId("toc-toggle").click();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  await page.getByTestId("toc-toggle").click();
  await expect(panel).toBeVisible();
  await page.getByText("Paragraph 2.").first().click({ position: { x: 5, y: 5 } });
  await expect(panel).toHaveCount(0);
  await waitEditable(page);
  await page.keyboard.type("x");
  await expect.poll(() => localUpdates(page)).toBeGreaterThan(0);
});

test("an outside press on the bar closes the narrow panel", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await page.getByTestId("file-menu").click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await expect(page.getByTestId("file-menu-list")).toBeVisible();
});

test("the three-dots menu opens with the keyboard over the narrow panel and stays on top of it", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await page.getByTestId("toc-toggle").click();
  const panel = page.getByTestId("side-panel");
  await expect(panel).toBeVisible();
  await page.getByTestId("file-menu").focus();
  await page.keyboard.press("Enter");
  const list = page.getByTestId("file-menu-list");
  await expect(list).toBeVisible();
  await expect(panel).toBeVisible();
  const menu = (await list.boundingBox())!;
  const side = (await panel.boundingBox())!;
  const left = Math.max(menu.x, side.x);
  const right = Math.min(menu.x + menu.width, side.x + side.width);
  const top = Math.max(menu.y, side.y);
  const bottom = Math.min(menu.y + menu.height, side.y + side.height);
  expect(right - left, "the menu overlaps the panel in width").toBeGreaterThan(20);
  expect(bottom - top, "the menu overlaps the panel in height").toBeGreaterThan(20);
  const onTop = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[data-testid='file-menu-list']") !== null, [(left + right) / 2, (top + bottom) / 2]);
  expect(onTop).toBe(true);
});

test("the active entry follows the scroll", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await openPanel(page);
  const current = () => page.locator('[data-testid="toc-entry"][aria-current="location"]');
  await expect(current()).toHaveText("Alpha plan");
  await expect(current()).toHaveCount(1);
  for (const [title, index] of [["Beta scope", 1], ["Delta wrap-up", 3], ["Gamma detail", 2]] as const) {
    await page.evaluate((wanted) => {
      const heading = [...document.querySelectorAll(".bn-block-content[data-content-type='heading']")].find((el) => el.textContent?.includes(wanted))!;
      const scroller = document.querySelector("[data-testid='body']")!;
      scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 10;
    }, title);
    await expect(current()).toHaveText(title);
    expect(await entries(page).nth(index).getAttribute("aria-current")).toBe("location");
  }
  await body(page).evaluate((el) => (el.scrollTop = 0));
  await expect(current()).toHaveText("Alpha plan");
});

const current = (page: Page) => page.locator('[data-testid="toc-entry"][aria-current="location"]');
const scrollHeadingTo = (page: Page, title: string) =>
  page.evaluate((wanted) => {
    const heading = [...document.querySelectorAll(".bn-block-content[data-content-type='heading']")].find((el) => el.textContent === wanted)!;
    const scroller = document.querySelector("[data-testid='body']")!;
    scroller.scrollTop += heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 10;
  }, title);
const toggleFocused = (page: Page) => expect(page.getByTestId("toc-toggle")).toBeFocused();

/** 300 headings and 1500 blocks. */
function bigBlocks(headings = 300, paragraphs = 4) {
  const blocks: unknown[] = [];
  for (let i = 0; i < headings; i++) {
    blocks.push(head(1 + (i % 3), `Section ${i}`));
    for (let j = 0; j < paragraphs; j++) blocks.push(para(j));
  }
  return blocks;
}

test("a change of the alignment of a heading re-creates its element and the entry still follows the scroll", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await waitEditable(page);
  await openPanel(page);
  await scrollHeadingTo(page, "Beta scope");
  await expect(current(page)).toHaveText("Beta scope");
  await page.evaluate(() => {
    const editor = window.__blocknoteWopi!.editor!;
    const target = editor.document.find((block) => block.type === "heading" && JSON.stringify(block.content).includes("Gamma detail"))!;
    const node = document.querySelector(`[data-id="${target.id}"] .bn-block-content`) as HTMLElement & { __old?: boolean };
    node.__old = true;
    editor.updateBlock(target.id, { props: { textAlignment: "center" } } as never);
  });
  await expect.poll(() => page.evaluate(() => {
    const centred = [...document.querySelectorAll<HTMLElement & { __old?: boolean }>(".bn-block-content[data-content-type='heading'][data-text-alignment='center']")];
    return centred.length === 1 && centred[0]!.__old === undefined;
  })).toBe(true);
  await scrollHeadingTo(page, "Gamma detail");
  await expect(current(page)).toHaveText("Gamma detail");
  await scrollHeadingTo(page, "Delta wrap-up");
  await expect(current(page)).toHaveText("Delta wrap-up");
});

test("a long document: a jump to the end marks the last heading, a jump to the top the first, a click marks any entry", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const name = uniqueName("toc-big", "docs");
  await server.putFile(name, docsHostBytes(documentText(bigBlocks())));
  await openFile(page, server, "alice", name);
  await openPanel(page);
  await expect(entries(page)).toHaveCount(300);
  expect(await editorLocator(page).locator(".bn-block-content").count()).toBeGreaterThanOrEqual(1500);
  await body(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(current(page)).toHaveText("Section 299");
  await expect(current(page)).toHaveCount(1);
  await body(page).evaluate((el) => (el.scrollTop = 0));
  await expect(current(page)).toHaveText("Section 0");
  await body(page).evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await expect(current(page)).not.toHaveText("Section 0");
  await expect(current(page)).not.toHaveText("Section 299");
  await body(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(current(page)).toHaveText("Section 299");
  await body(page).evaluate((el) => (el.scrollTop = 0));
  await expect(current(page)).toHaveText("Section 0");
  for (const index of [299, 150, 298, 297, 1, 296, 299]) {
    await entries(page).nth(index).click();
    await expect(current(page)).toHaveText(`Section ${index}`);
    await scrollEnded(page);
    await expect(current(page)).toHaveText(`Section ${index}`);
  }
});

test("a click on the last entry marks it when the document cannot scroll further", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await openPanel(page);
  await entries(page).nth(3).click();
  await expect(current(page)).toHaveText("Delta wrap-up");
  await scrollEnded(page);
  await expect(current(page)).toHaveText("Delta wrap-up");
  await entries(page).nth(2).click();
  await expect(current(page)).toHaveText("Gamma detail");
  await scrollEnded(page);
  await expect(current(page)).toHaveText("Gamma detail");
  await body(page).evaluate((el) => (el.scrollTop = 0));
  await expect(current(page)).toHaveText("Alpha plan");
});

test("the focus goes to the toggle when the panel closes from inside", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await openPanel(page);
  await page.getByTestId("side-panel-close").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await toggleFocused(page);
  await openPanel(page);
  await page.getByTestId("side-panel-close").click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await toggleFocused(page);

  await page.setViewportSize({ width: 600, height: 800 });
  await page.getByTestId("toc-toggle").click();
  await entries(page).nth(0).focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await toggleFocused(page);

  await page.getByTestId("toc-toggle").click();
  await entries(page).nth(1).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await toggleFocused(page);
  await expect.poll(() => headingTop(page, "Beta scope")).toBeLessThan(40);

  await page.getByTestId("toc-toggle").click();
  await entries(page).nth(0).focus();
  await entries(page).nth(2).click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await toggleFocused(page);
});

test("a click on an entry keeps the focus and the selection of the editor", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await waitEditable(page);
  await caretAtEnd(page, "Paragraph 3");
  const updates = await localUpdates(page);
  await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await page.evaluate(() => window.__blocknoteWopi!.editor!.focus());
  const caret = await selection(page);
  await entries(page).nth(1).click();
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  expect(await selection(page)).toBe(caret);
  expect(await page.evaluate(() => document.activeElement?.closest(".bn-editor") !== null)).toBe(true);
  expect(await localUpdates(page)).toBe(updates);
});

test("one Escape closes the three-dots menu and leaves the narrow panel", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await page.getByTestId("file-menu").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("file-menu-list")).toBeVisible();
  await page.getByTestId("file-print").focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("file-menu-list")).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await expect(page.getByTestId("file-menu")).toBeFocused();
});

test("Escape in the editor does not close the narrow panel, and Escape from the panel does", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await openFile(page, server, "alice", await putDocs(server));
  await waitEditable(page);
  await caretAtEnd(page, "Paragraph 3");
  await page.getByTestId("toc-toggle").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await page.evaluate(() => window.__blocknoteWopi!.editor!.focus());
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("side-panel")).toBeVisible();
  await page.getByTestId("toc-toggle").focus();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
});

test("with the image preview open, Escape closes only the preview", async ({ page, server }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  const small = assetFile(pngBytes([9, 99, 199], 200, 150), "png");
  const blocks = [head(1, "With image"), para(1), { type: "image", props: { url: `asset:${small.id}`, name: "small.png", caption: "" } }, head(1, "After image"), para(2)];
  const name = uniqueName("toc-preview", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks), { assets: [small] }));
  await openFile(page, server, "alice", name);
  await expect.poll(async () => (await shownImages(page)).filter((image) => image.width > 0 && !image.missing).length).toBe(1);
  await waitEditable(page);
  await page.getByTestId("toc-toggle").click();
  await expect(page.getByTestId("side-panel")).toBeVisible();
  const button = editorLocator(page).locator('[data-content-type="image"]').getByRole("button", { name: "Open the image in a larger view" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toBeVisible();
});

test("an entry of a heading in a closed toggle scrolls to the toggle and leaves it closed", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const blocks: unknown[] = [head(1, "Top")];
  for (let i = 0; i < 20; i++) blocks.push(para(i));
  blocks.push({ type: "heading", props: { level: 2, isToggleable: true }, content: text("Folded section"), children: [head(3, "Inside fold"), para(1)] });
  for (let i = 0; i < 40; i++) blocks.push(para(i));
  blocks.push(head(1, "After fold"));
  for (let i = 0; i < 30; i++) blocks.push(para(i));
  const name = uniqueName("toc-fold", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await openPanel(page);
  await expect(entries(page)).toHaveText(["Top", "Folded section", "Inside fold", "After fold"]);
  const hiddenBox = () => page.evaluate(() => {
    const el = [...document.querySelectorAll(".bn-block-content[data-content-type='heading']")].find((n) => n.textContent === "Inside fold")!;
    return el.getClientRects().length;
  });
  expect(await hiddenBox()).toBe(0);
  const before = JSON.stringify(await editorBlocks(page));
  const updates = await localUpdates(page);
  await entries(page).nth(2).click();
  await expect.poll(() => headingTop(page, "Folded section")).toBeLessThan(40);
  expect(await headingTop(page, "Folded section")).toBeGreaterThanOrEqual(-1);
  expect(await hiddenBox()).toBe(0);
  await expect(page.locator(".bn-toggle-button").first()).toHaveAttribute("aria-expanded", "false");
  expect(JSON.stringify(await editorBlocks(page))).toBe(before);
  expect(await localUpdates(page)).toBe(updates);
  await expect(current(page)).toHaveText("Folded section");
  await entries(page).nth(3).click();
  await expect(current(page)).toHaveText("After fold");
});

test("a very long heading and 10000 headings do not freeze the page, and the list is cut at 2000", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const blocks: unknown[] = [head(1, "x".repeat(100_000))];
  for (let i = 0; i < 10_000; i++) blocks.push(head(1 + (i % 3), `Many ${i}`));
  const name = uniqueName("toc-cap", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  test.slow();
  await openFile(page, server, "alice", name);
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "true", { timeout: 60_000 });
  const start = Date.now();
  await page.getByTestId("toc-toggle").click();
  await expect(entries(page)).toHaveCount(2000, { timeout: 15_000 });
  console.log(`list of 2000 entries after ${Date.now() - start} ms`);
  await expect(page.getByTestId("toc-cut")).toHaveText("The list shows the first 2000 headings.");
  expect((await entries(page).first().textContent())!.length).toBe(201);
  expect((await entries(page).first().getAttribute("title"))!.length).toBe(501);
  const frame = await page.evaluate(() => new Promise<number>((resolve) => {
    const t0 = performance.now();
    requestAnimationFrame(() => resolve(performance.now() - t0));
  }));
  expect(frame).toBeLessThan(1000);

  const target = entries(page).nth(1500);
  const text = (await target.textContent())!;
  const before = await body(page).evaluate((el) => el.scrollTop);
  await target.click();
  await expect.poll(() => body(page).evaluate((el) => el.scrollTop), { timeout: 15_000 }).toBeGreaterThan(before);
  const heading = editorLocator(page).locator(`[data-id="${await target.getAttribute("data-block-id")}"] .bn-inline-content`);
  await heading.click();
  await page.keyboard.press("End");
  await page.keyboard.type("Z");
  await expect(heading).toHaveText(`${text}Z`, { timeout: 5000 });
});
