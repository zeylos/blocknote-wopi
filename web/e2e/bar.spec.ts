import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { blockTexts, caretAtEnd, editorLocator, newPage, openFile, tune, uniqueName, waitEditable } from "./helpers";

const LONG = Array.from({ length: 150 }, (_, index) => `Line ${index}\n`).join("\n");

test("the large title shows the file name and the bar title waits for the scroll", async ({ page, server }) => {
  const name = uniqueName("bar-title");
  await server.putFile(name, LONG);
  await openFile(page, server, "alice", name);
  await expect(page.getByTestId("file-name")).toHaveText(name);
  await expect(page.getByTestId("file-name")).toBeVisible();
  await expect(page.getByTestId("bar-file-name")).toBeHidden();
  await page.getByTestId("body").evaluate((body) => (body.scrollTop = body.scrollHeight));
  await expect(page.getByTestId("bar-file-name")).toBeVisible();
  await expect(page.getByTestId("bar-file-name")).toHaveText(name);
  await page.getByTestId("body").evaluate((body) => (body.scrollTop = 0));
  await expect(page.getByTestId("bar-file-name")).toBeHidden();
});

test("the modify toggle stops the typing and a second click permits it again", async ({ browser, server }) => {
  const name = uniqueName("bar-mode");
  await server.putFile(name, "Alpha\n");
  const alice = await newPage(browser);
  await openFile(alice.page, server, "alice", name);
  await waitEditable(alice.page);
  const toggle = alice.page.getByTestId("mode-toggle");
  await expect(toggle).not.toHaveAttribute("aria-pressed", /.*/);
  await expect(toggle).toHaveAccessibleName("Editing, switch to read-only");
  await expect(toggle).toHaveAttribute("title", "Switch to read-only");
  await expect(toggle).toContainText("Editing");
  await toggle.click();
  await expect(toggle).toBeFocused();
  await expect(toggle).not.toHaveAttribute("aria-pressed", /.*/);
  await expect(toggle).toHaveAccessibleName("Read-only, switch to editing");
  await expect(toggle).toHaveAttribute("title", "Switch to editing");
  await expect(toggle).toContainText("Read-only");
  await expect(editorLocator(alice.page)).toHaveAttribute("contenteditable", "false");
  await expect(alice.page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);
  await alice.page.getByText("Alpha").click();
  await alice.page.keyboard.type("zzz");
  await toggle.click();
  await waitEditable(alice.page);
  await caretAtEnd(alice.page, "Alpha");
  await alice.page.keyboard.type(" more");
  await expect.poll(() => blockTexts(alice.page)).toEqual(["Alpha more"]);
  await alice.context.close();
});

test("a reader has no modify toggle", async ({ browser, server }) => {
  const name = uniqueName("bar-reader");
  await server.putFile(name, "Alpha\n");
  const alice = await newPage(browser);
  const bob = await newPage(browser);
  await openFile(alice.page, server, "alice", name);
  await openFile(bob.page, server, "bob", name);
  await expect(bob.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  await expect(bob.page.getByTestId("file-menu")).toBeVisible();
  await expect(alice.page.getByTestId("mode-toggle")).toHaveCount(1);
  await expect(bob.page.getByTestId("mode-toggle")).toHaveCount(0);
  await alice.context.close();
  await bob.context.close();
});

test("the menu opens from the three-dots button, under its right edge", async ({ page, server }) => {
  const name = uniqueName("bar-menu");
  await server.putFile(name, "Alpha\n");
  await openFile(page, server, "alice", name);
  const button = page.getByTestId("file-menu");
  await expect(button).toHaveAccessibleName("File");
  await button.click();
  const list = page.getByTestId("file-menu-list");
  await expect(list).toBeVisible();
  const [b, l] = [await button.boundingBox(), await list.boundingBox()];
  expect(Math.abs(b!.x + b!.width - (l!.x + l!.width))).toBeLessThanOrEqual(1);
  expect(l!.y).toBeGreaterThanOrEqual(b!.y + b!.height);
  await page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
});

test("two users see the circle of each other", async ({ browser, server }) => {
  const name = uniqueName("bar-users");
  await server.putFile(name, "Alpha\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  const circle = a.page.getByTestId("user");
  await expect(circle).toHaveCount(1);
  await expect(circle).toHaveAttribute("title", "Carol");
  await expect(circle.locator(".user-circle")).toBeVisible();
  await expect(c.page.getByTestId("user")).toHaveAttribute("title", "Alice");
  await a.context.close();
  await c.context.close();
});

test("the modify toggle keeps the editor view and the scroll position", async ({ page, server }) => {
  const name = uniqueName("bar-keep");
  await server.putFile(name, LONG);
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  const body = page.getByTestId("body");
  await body.evaluate((element) => (element.scrollTop = element.scrollHeight / 2));
  const before = await body.evaluate((element) => element.scrollTop);
  expect(before).toBeGreaterThan(0);
  await editorLocator(page).evaluate((element) => ((window as unknown as { __view: Element }).__view = element));
  const toggle = page.getByTestId("mode-toggle");
  const sameView = () => page.evaluate(() => (window as unknown as { __view: Element }).__view === document.querySelector(".bn-editor"));
  await toggle.click();
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
  await expect(editorLocator(page)).not.toHaveAttribute("tabindex", /.*/);
  expect(await sameView()).toBe(true);
  await toggle.click();
  await waitEditable(page);
  await expect(editorLocator(page)).toHaveAttribute("tabindex", "0");
  expect(await sameView()).toBe(true);
  expect(await body.evaluate((element) => element.scrollTop)).toBe(before);
});

test("the modify toggle also switches the controls of the block views", async ({ page, server }) => {
  const name = uniqueName("bar-controls", "docs");
  const blocks = [
    { type: "checkListItem", content: [{ type: "text", text: "task" }] },
    { type: "callout", content: [{ type: "text", text: "note" }] },
  ];
  await server.putFile(name, docsHostBytes(documentText(blocks)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  const controls = { box: editorLocator(page).locator('input[type="checkbox"]'), callout: editorLocator(page).locator(".bn-callout-emoji") };
  await expect(controls.box).toBeEnabled();
  await expect(controls.callout).toHaveAttribute("aria-disabled", "false");
  const toggle = page.getByTestId("mode-toggle");
  await toggle.click();
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");
  await expect(controls.box).toBeDisabled();
  await expect(controls.callout).toHaveAttribute("aria-disabled", "true");
  await toggle.click();
  await waitEditable(page);
  await expect(controls.box).toBeEnabled();
  await expect(controls.callout).toHaveAttribute("aria-disabled", "false");
});

/** The boxes of the bar, to check that no group overlaps another and that nothing scrolls. */
async function barGeometry(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".status-bar")!;
    const box = (element: Element | null) => {
      const rect = element?.getBoundingClientRect();
      return rect && rect.width > 0 ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null;
    };
    return {
      bar: box(bar)!,
      scrolls: bar.scrollWidth > bar.clientWidth || document.documentElement.scrollWidth > window.innerWidth,
      left: box(bar.querySelector(".bar-left")),
      title: box(document.querySelector('[data-testid="bar-file-name"]')),
      right: box(bar.querySelector(".bar-right")),
    };
  });
}

test("the modify toggle shows its text on a wide window and only its icon on a narrow one", async ({ browser, server }) => {
  const name = uniqueName("bar-text");
  await server.putFile(name, "Alpha\n");
  const alice = await newPage(browser);
  const { page } = alice;
  await page.setViewportSize({ width: 1400, height: 800 });
  await openFile(page, server, "alice", name);
  const toggle = page.getByTestId("mode-toggle");
  const label = page.getByTestId("mode-label");
  await expect(label).toBeVisible();
  await expect(label).toHaveText("Editing");
  const wide = await toggle.boundingBox();
  await toggle.click();
  await expect(label).toHaveText("Read-only");
  const reading = await toggle.boundingBox();
  expect(reading!.width).toBeGreaterThan(wide!.width);
  const [outer, inner, icon] = await Promise.all([toggle, label, toggle.locator("svg")].map((locator) => locator.evaluate((el) => el.getBoundingClientRect().width)));
  expect(outer, "no reserved space").toBeLessThanOrEqual(icon! + inner! + 6 + 9 + 12 + 1);
  for (const width of [1100, 900, 801]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(label).toBeVisible();
    expect((await barGeometry(page)).scrolls, `${width}`).toBe(false);
  }
  for (const width of [800, 700, 560, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(label).toBeHidden();
    await expect(toggle).toHaveAccessibleName("Read-only, switch to editing");
    await expect(toggle).toHaveAttribute("title", "Switch to editing");
    const box = await toggle.boundingBox();
    expect(box!.width, `${width}`).toBe(box!.height);
    expect((await barGeometry(page)).scrolls, `${width}`).toBe(false);
  }
  await alice.context.close();
});

test("the icon buttons of the bar have one size", async ({ page, server }) => {
  const name = uniqueName("bar-size");
  await server.putFile(name, "# Alpha\n\nBeta\n");
  await page.setViewportSize({ width: 560, height: 800 });
  await openFile(page, server, "alice", name);
  await expect(page.getByTestId("toc-toggle")).toBeVisible();
  const sizes = await page.locator(".bar-button").evaluateAll((buttons) => buttons.map((button) => [button.getBoundingClientRect().width, button.getBoundingClientRect().height, button.querySelector("svg")!.getBoundingClientRect().width]));
  expect(sizes).toHaveLength(3);
  for (const size of sizes) expect(size).toEqual(sizes[0]);
  const bar = await page.locator(".status-bar").boundingBox();
  expect(sizes[0]![1]).toBeLessThan(bar!.height);
});

test("the bar keeps its row at each width with five users, a long name, and a long status", async ({ browser, server }) => {
  const name = uniqueName("bar-fit-" + "x".repeat(20));
  await server.putFile(name, LONG);
  for (const locale of ["en-GB", "fr-FR"]) {
    const context = await browser.newContext({ locale });
    await tune(context);
    const page = await context.newPage();
    await openFile(page, server, "alice", name);
    await page.getByTestId("body").evaluate((body) => (body.scrollTop = body.scrollHeight));
    await expect(page.getByTestId("bar-file-name")).toBeVisible();
    await page.evaluate(() => {
      document.querySelector('[data-testid="bar-file-name"] > span')!.textContent = "A very long file name ".repeat(12);
      const users = document.querySelector(".users")!;
      const circle = document.createElement("li");
      circle.className = "user";
      circle.innerHTML = '<span class="user-circle" data-initials="AB" style="background:#188038;color:#fff"></span>';
      for (let index = 0; index < 4; index++) users.append(circle.cloneNode(true));
      const more = document.createElement("li");
      more.className = "user";
      more.innerHTML = '<span class="user-circle user-circle-more" data-initials="+3"></span>';
      users.append(more);
      const menu = document.querySelector(".file-menu")!;
      const working = document.createElement("span");
      working.className = "file-working";
      working.textContent = document.documentElement.lang === "fr" ? "Traitement en cours…" : "Working…";
      menu.append(working);
    });
    for (const width of [1400, 1100, 900, 801, 800, 700, 561, 560, 360]) {
      await page.setViewportSize({ width, height: 800 });
      const g = await barGeometry(page);
      const tag = `${locale} ${width}`;
      expect(g.scrolls, tag).toBe(false);
      expect(g.left!.right, tag).toBeLessThanOrEqual(g.right!.left);
      if (g.title) {
        expect(g.left!.right, tag).toBeLessThanOrEqual(g.title.left + 1);
        expect(g.title.right, tag).toBeLessThanOrEqual(g.right!.left + 1);
      }
      expect(g.right!.right, tag).toBeLessThanOrEqual(g.bar.right);
      expect(g.right!.bottom - g.right!.top, tag).toBeLessThanOrEqual(g.bar.bottom - g.bar.top);
    }
    await context.close();
  }
});
