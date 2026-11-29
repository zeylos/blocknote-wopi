import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { docsHostBytes, documentText } from "./docsHelpers";
import { openFile, tune, uniqueName, waitEditable } from "./helpers";

const text = (value: string) => [{ type: "text", text: value, styles: {} }];
const para = (value: string) => ({ type: "paragraph", content: text(value) });
const head = (level: number, value: string, children: unknown[] = [], isToggleable = false) => ({ type: "heading", props: { level, isToggleable }, content: text(value), children });

const TOLERANCE = 3;
const LEVELS = [1, 2, 3, 4, 5, 6];
const LONG = "This heading is long enough to wrap onto a second line in the page ".repeat(4);

function blocks() {
  const out: unknown[] = [];
  for (const level of LEVELS) out.push(head(level, `Level ${level}`));
  out.push(para("Between"));
  for (const level of [3, 4, 5, 6]) out.push(head(level, `Wrapped ${level} ${LONG}`));
  out.push(para("Between"));
  out.push(head(3, "Parent three", [head(4, "Nested four", [head(5, "Nested five")])]));
  return out;
}

/** The vertical offset between the centre of the side menu and the centre of the first line of the heading. */
async function offsetOf(page: Page, title: string): Promise<number> {
  const heading = page.locator(".bn-block-content[data-content-type='heading']", { hasText: title }).first();
  await heading.scrollIntoViewIfNeeded();
  const box = (await heading.locator(".bn-inline-content").boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 6);
  await expect(page.locator(".bn-side-menu")).toBeVisible();
  const menu = (await page.locator(".bn-side-menu").boundingBox())!;
  const line = await heading.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.querySelector(".bn-inline-content")!);
    const rect = range.getClientRects()[0]!;
    return rect.top + rect.height / 2;
  });
  return menu.y + menu.height / 2 - line;
}

test.beforeEach(async ({ page }) => {
  await tune(page);
});

test("the side menu stays on the first line of a heading of each level 1 to 6", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const name = uniqueName("heading-menu", "docs");
  await server.putFile(name, docsHostBytes(documentText(blocks())));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  const titles = [...LEVELS.map((level) => `Level ${level}`), ...[3, 4, 5, 6].map((level) => `Wrapped ${level}`), "Parent three", "Nested four", "Nested five"];
  const offsets: Record<string, number> = {};
  for (const title of titles) offsets[title] = Math.round((await offsetOf(page, title)) * 10) / 10;
  for (const title of titles) expect(Math.abs(offsets[title]!), title).toBeLessThanOrEqual(TOLERANCE);
});

test("the side menu stays on the first line of a Markdown heading of each level 1 to 6", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const name = uniqueName("heading-menu-md");
  await server.putFile(name, LEVELS.map((level) => `${"#".repeat(level)} Level ${level}\n\nBetween`).join("\n\n"));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  const offsets: Record<string, number> = {};
  for (const level of LEVELS) offsets[`Level ${level}`] = Math.round((await offsetOf(page, `Level ${level}`)) * 10) / 10;
  for (const [title, offset] of Object.entries(offsets)) expect(Math.abs(offset), title).toBeLessThanOrEqual(TOLERANCE);
});

test("the side menu stays on the first line of a toggle heading of each level 1 to 6", async ({ page, server }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const name = uniqueName("heading-menu-toggle", "docs");
  const toggled = LEVELS.map((level) => head(level, `Toggle ${level}`, [para(`Inside ${level}`)], true));
  await server.putFile(name, docsHostBytes(documentText(toggled)));
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await expect(page.locator(".bn-toggle-button")).toHaveCount(6);
  for (const level of LEVELS) expect(Math.abs(await offsetOf(page, `Toggle ${level}`)), `Toggle ${level}`).toBeLessThanOrEqual(TOLERANCE);
});
