import type { Browser } from "@playwright/test";
import type { RunningServer } from "../tests/helpers/server";
import { expect, test } from "./fixtures";
import { caretAtEnd, hostText, openFile, uniqueName, waitEditable } from "./helpers";

const SMALL = "# Doc\n\nAlpha line\n\nBeta line\n";
const FILLER = Array.from({ length: 1500 }, (_, i) => `Filler paragraph ${i} with enough words to make the file larger.`).join("\n\n");
const LARGE = `${SMALL}\n${FILLER}\n`;

// These tests use the timers of production: no `tune`. The file push waits 2 s after the last change.
async function typeThenClose(browser: Browser, server: RunningServer, content: string, waitMs: number): Promise<string> {
  const name = uniqueName("close");
  await server.putFile(name, content);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await openFile(page, server, "alice", name);
    await waitEditable(page);
    await caretAtEnd(page, "Beta line");
    await page.keyboard.type(" edit");
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    await page.close();
  } finally {
    await context.close();
  }
  return name;
}

test.describe("a tab that closes after the last key", () => {
  for (const waitMs of [0, 300, 2500]) {
    test(`small file, ${waitMs} ms after the last key: the edit is on the host`, async ({ browser, server }) => {
      test.setTimeout(60_000);
      expect(Buffer.byteLength(SMALL)).toBeLessThan(60_000);
      const name = await typeThenClose(browser, server, SMALL, waitMs);
      await expect.poll(() => hostText(server, name), { timeout: 20_000 }).toContain("Beta line edit");
    });
  }

  // Above 60 000 bytes the browser does not send the last push of a closing tab. The 2.5 s wait lets the push finish.
  test("large file, 2500 ms after the last key: the edit is on the host", async ({ browser, server }) => {
    test.setTimeout(90_000);
    expect(Buffer.byteLength(LARGE)).toBeGreaterThan(90_000);
    const name = await typeThenClose(browser, server, LARGE, 2500);
    await expect.poll(() => hostText(server, name), { timeout: 30_000 }).toContain("Beta line edit");
  });
});
