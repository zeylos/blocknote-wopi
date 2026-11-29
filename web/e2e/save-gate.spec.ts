import type { Page } from "@playwright/test";
import { markdownProfile } from "../src/profiles/markdown";
import { expect, test } from "./fixtures";
import { FAST, caretAtEnd, editorLocator, encode, hostText, openFile, pasteItems, pasteTimed, tune, uniqueName, waitEditable, waitSaved } from "./helpers";

type Server = Parameters<typeof openFile>[1];

// The timing of production: a quiet time of 2 s before the push, so a page close or a tab switch can come first.
const REAL = { ...FAST, pushIntervalMs: 2000 };

const wwwLine = (count: number) => Array.from({ length: count }, (_, i) => `www.a${i}.com`).join(" ");
const boldRuns = (count: number) => Array.from({ length: count }, () => [{ type: "text", text: "a", styles: { bold: true } }, { type: "text", text: " ", styles: {} }]).flat();
const insertInline = (page: Page, content: unknown[]) => page.evaluate((items) => window.__blocknoteWopi!.editor!.insertInlineContent(items as never), content);

const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });

/** The text of the host file, and the answer of the open path for it. */
async function hostOpens(server: Server, name: string): Promise<{ text: string; opens: boolean; detail: string }> {
  const text = await hostText(server, name);
  const result = markdownProfile.parse(encode(text));
  return { text, opens: result.ok, detail: result.ok ? "" : result.error.message };
}

async function expectHostOpens(server: Server, name: string): Promise<string> {
  const { text, opens, detail } = await hostOpens(server, name);
  expect(opens, `the host file has ${text.length} bytes and the open path says: ${detail}`).toBe(true);
  return text;
}

// The normal push comes after 8 s. A verdict within 4 s can only come from the early check.
const LATE_PUSH = { ...FAST, pushIntervalMs: 8000 };

/** Waits until the early check or a push gave a verdict for the current version of the document. */
const waitVerdict = (page: Page) =>
  expect
    .poll(
      () =>
      page.evaluate(() => {
        const gate = window.__blocknoteWopi!.gate!();
        return gate.verdictVersion === gate.docVersion;
      }),
      { timeout: 4000 },
    )
    .toBe(true);

async function openFirst(page: Page, server: Server, prefix: string, tuning: object = REAL): Promise<string> {
  await tune(page, tuning);
  const name = uniqueName(prefix);
  await server.putFile(name, "first\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "first");
  return name;
}

async function pasteAddresses(page: Page): Promise<void> {
  await page.keyboard.press("Enter");
  await pasteItems(page, { "text/plain": wwwLine(4100) });
}

test.describe("a page that is hidden", () => {
  test("does not push a file that the open path refuses, and does not show Saved", async ({ page, server }) => {
    const name = await openFirst(page, server, "gate-hidden");
    await pasteAddresses(page);
    await hide(page);
    await expect(page.getByTestId("notice-save-refused")).toBeVisible();
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "not-saved");
    await page.waitForTimeout(1500);
    expect(await expectHostOpens(server, name)).toBe("first\n");
    await expect(page.getByTestId("connection")).not.toHaveAttribute("data-state", "saved");
  });

  test("goes through the check, with the early check off: the notice shows and nothing is pushed", async ({ page, server }) => {
    // The normal push comes after 8 s, so only the check of the hidden page can show the notice within 5 s.
    const name = await openFirst(page, server, "gate-hidden-check", { ...FAST, pushIntervalMs: 8000, earlyQuietMs: 600_000 });
    await pasteAddresses(page);
    await hide(page);
    await expect(page.getByTestId("notice-save-refused")).toBeVisible({ timeout: 5000 });
    await page.waitForTimeout(1000);
    expect(await expectHostOpens(server, name)).toBe("first\n");
  });

  test("pushes a normal edit at hide, before the push interval ends", async ({ page, server }) => {
    const name = await openFirst(page, server, "gate-hidden-control", { ...FAST, pushIntervalMs: 60_000 });
    await page.keyboard.insertText("ok");
    await hide(page);
    // The normal push cannot come within the test: only the push at hide can reach the host.
    await expect.poll(() => hostText(server, name), { timeout: 15_000 }).toContain("firstok");
    await expectHostOpens(server, name);
  });
});

test.describe("a page close after a paste that the open path refuses", () => {
  test("at once: the host file opens", async ({ page, server }) => {
    const name = await openFirst(page, server, "gate-close-now");
    await pasteAddresses(page);
    await page.close({ runBeforeUnload: false });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await expectHostOpens(server, name);
  });

  test("after the verdict: the host file opens and holds the old text", async ({ page, server }) => {
    const name = await openFirst(page, server, "gate-close-later", LATE_PUSH);
    await pasteAddresses(page);
    await waitVerdict(page);
    await expect(page.getByTestId("notice-save-refused")).toContainText("links");
    await page.close({ runBeforeUnload: false });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(await expectHostOpens(server, name)).toBe("first\n");
  });
});

test.describe("an edit after an undo of a refused change", () => {
  async function refuseThenUndo(page: Page, server: Server, prefix: string, tuning: object = REAL): Promise<string> {
    const name = await openFirst(page, server, prefix, tuning);
    await insertInline(page, boldRuns(4100));
    await expect(page.getByTestId("notice-save-refused")).toBeVisible();
    await page.keyboard.press("Control+z");
    await expect(editorLocator(page)).not.toContainText("a a a a");
    await caretAtEnd(page, "first");
    await page.keyboard.insertText("ok");
    return name;
  }

  test("reaches the host at page close, when the close comes after the early check", async ({ page, server }) => {
    const name = await refuseThenUndo(page, server, "gate-stale", LATE_PUSH);
    await waitVerdict(page);
    await page.close({ runBeforeUnload: false });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(await expectHostOpens(server, name)).toContain("firstok");
  });

  test("at once: the edit can be lost, and the host file opens", async ({ page, server }) => {
    const name = await refuseThenUndo(page, server, "gate-stale-now");
    await page.close({ runBeforeUnload: false });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await expectHostOpens(server, name);
  });
});

test("the edit after an undo of a refused change reaches the host within a few seconds", async ({ page, server }) => {
  // The unit test covers the long back-off after many failures. This test checks the path in a browser.
  const name = await openFirst(page, server, "gate-retry", { ...FAST, pushIntervalMs: 1000, backoff: { minMs: 30_000, maxMs: 30_000, delayedMs: 30_000 } });
  await insertInline(page, boldRuns(4100));
  await expect(page.getByTestId("notice-save-refused")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(editorLocator(page)).not.toContainText("a a a a");
  await caretAtEnd(page, "first");
  await page.keyboard.insertText("ok");
  await expect.poll(() => hostText(server, name), { timeout: 8000 }).toContain("firstok");
  await expectHostOpens(server, name);
});

test.describe("4100 short lines pasted in a block that holds plain text", () => {
  const lines = Array.from({ length: 4100 }, (_, i) => `line ${i}`).join("\n");

  for (const [label, start] of [
    ["code block", "```\nstart\n```\n"],
    ["math block", "$$\nstart\n$$\n"],
  ] as const) {
    test(`go into a ${label}, and the file saves and opens`, async ({ page, server }) => {
      await tune(page, FAST);
      const name = uniqueName("gate-lines");
      await server.putFile(name, start);
      await openFile(page, server, "alice", name);
      await waitEditable(page);
      await caretAtEnd(page, "start");
      await pasteItems(page, { "text/plain": lines });
      await expect(editorLocator(page)).toContainText("line 4099");
      await expect(page.getByTestId("notice-paste-refused")).toHaveCount(0);
      await expect(page.getByTestId("notice-save-refused")).toHaveCount(0);
      await waitSaved(page);
      await expect.poll(() => hostText(server, name)).toContain("line 4099");
      await expectHostOpens(server, name);
    });
  }
});

test("a clipboard text above the size limit is refused at once, with no freeze", async ({ page, server }) => {
  await tune(page, FAST);
  const name = uniqueName("gate-big");
  await server.putFile(name, "first\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await caretAtEnd(page, "first");
  const ms = await pasteTimed(page, { "text/plain": "[".repeat(2 * 1024 * 1024) });
  await expect(page.getByTestId("notice-paste-refused")).toBeVisible();
  expect(ms).toBeLessThan(1000);
  await expect(editorLocator(page)).not.toContainText("[[[[[[");
});
