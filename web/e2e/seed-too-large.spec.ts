import { expect, test } from "./fixtures";
import { newPage, newTunedPage, status, uniqueName } from "./helpers";

// A small frame limit stands for a file whose seed is above the real limit: the tuning key `maxUpdateBytes` replaces it.
const HEADINGS = `${Array.from({ length: 200 }, (_, i) => `# heading ${i}`).join("\n\n")}\n`;

test("a seed above the frame limit opens as read-only text for every user, with no loop of seed attempts", async ({ browser, server }) => {
  const name = uniqueName("seed-large");
  await server.putFile(name, HEADINGS);
  const before = await server.fakeState(name);
  const a = await newTunedPage(browser, { maxUpdateBytes: 3000 });
  await a.page.goto(server.launchUrl("alice", name));
  await expect(a.page.getByTestId("refused-message")).toContainText("too many elements");
  await expect(a.page.getByTestId("refused-text")).toContainText("# heading 0");
  await expect(a.page.locator(".bn-editor")).toHaveCount(0);
  await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
  await expect(a.page.getByTestId("local-notice")).toHaveCount(0);
  expect((await status(a.page)).state).toBe("synced");

  const c = await newTunedPage(browser, { maxUpdateBytes: 3000 });
  await c.page.goto(server.launchUrl("carol", name));
  await expect(c.page.getByTestId("refused-message")).toContainText("too many elements");
  await expect(c.page.locator(".bn-editor")).toHaveCount(0);
  // No close and no new seed: the first writer stays in the room with its refusal.
  await a.page.waitForTimeout(1500);
  expect((await status(a.page)).state).toBe("synced");
  expect((await status(c.page)).state).toBe("synced");
  await Promise.all([a.context.close(), c.context.close()]);
  const after = await server.fakeState(name);
  expect(after.putCount).toBe(0);
  expect(after.hash).toBe(before.hash);
});

// The seed of this file is about 9.4 MB: above 8 MiB, below the limit of 15 MiB.
const table = (rows: number) => `|${"a|".repeat(100)}\n|${"-|".repeat(100)}\n${`|${"b|".repeat(100)}\n`.repeat(rows - 1)}\n`;
const LARGEST = `${"# h\n".repeat(16_997)}${table(75).repeat(3)}`;

test("the largest md file that the profile accepts opens as an editor for a writer, and a second page reads it", async ({ browser, server }) => {
  test.setTimeout(240_000);
  const name = uniqueName("seed-largest");
  await server.putFile(name, LARGEST);
  const a = await newPage(browser);
  await a.page.goto(server.launchUrl("alice", name));
  await expect(a.page.locator(".bn-editor")).toBeVisible({ timeout: 120_000 });
  await expect(a.page.getByTestId("refused")).toHaveCount(0);
  expect((await status(a.page)).state).toBe("synced");
  const c = await newPage(browser);
  await c.page.goto(server.launchUrl("carol", name));
  await expect(c.page.locator(".bn-editor")).toBeVisible({ timeout: 120_000 });
  await expect(c.page.getByTestId("refused")).toHaveCount(0);
  await Promise.all([a.context.close(), c.context.close()]);
  expect((await server.fakeState(name)).putCount).toBe(0);
});
