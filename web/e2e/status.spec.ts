import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { caretAtEnd, expectHostText, newPage, openFile, status, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

const states = (page: Page) =>
  page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __states: string[] }).__states = seen;
    const label = document.querySelector('[data-testid="connection"]')!;
    seen.push(label.getAttribute("data-state")!);
    new MutationObserver(() => seen.push(label.getAttribute("data-state")!)).observe(label, { attributes: true, attributeFilter: ["data-state"] });
  });

const seenStates = (page: Page) => page.evaluate(() => (window as unknown as { __states: string[] }).__states);

test("the live region stays still while the label flips between saving and saved at each push", async ({ page, server }) => {
  await tune(page);
  const name = uniqueName("live");
  await server.putFile(name, "# T\n\nbody\n");
  await openFile(page, server, "alice", name);
  await waitEditable(page);
  await states(page);
  await page.evaluate(() => {
    const live = document.querySelector('[data-testid="live-status"]')!;
    const w = window as unknown as { __live: number };
    w.__live = 0;
    new MutationObserver(() => w.__live++).observe(live, { childList: true, characterData: true, subtree: true });
  });
  await caretAtEnd(page, "body");
  for (const word of [" one", " two", " three"]) {
    await page.keyboard.type(word);
    await waitServerHolds(page);
    await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "saved");
  }
  expect(await seenStates(page)).toContain("saving");
  expect(await page.evaluate(() => (window as unknown as { __live: number }).__live)).toBe(0);
});

test("a writer that is not the syncer says saved after the save of the syncer, and not before", async ({ browser, server }) => {
  const name = uniqueName("other");
  await server.putFile(name, "# T\n\nbody\n");
  const a = await newPage(browser);
  const c = await newPage(browser);
  await openFile(a.page, server, "alice", name);
  await openFile(c.page, server, "carol", name);
  await waitEditable(a.page);
  await waitEditable(c.page);
  await expect.poll(async () => [(await status(a.page)).syncer, (await status(c.page)).syncer].filter(Boolean).length).toBe(1);
  const other = (await status(a.page)).syncer ? c.page : a.page;
  await states(other);
  await other.evaluate(() => ((window as unknown as { __states: string[] }).__states.length = 0));
  await caretAtEnd(other, "body");
  await other.keyboard.type(" more");
  await expect(other.getByTestId("connection")).toHaveAttribute("data-state", "saved");
  await expectHostText(server, name, "# T\n\nbody more\n");
  const seen = await seenStates(other);
  expect(seen).toContain("saving");
  expect(seen.indexOf("saving")).toBeLessThan(seen.indexOf("saved"));
  await a.context.close();
  await c.context.close();
});
