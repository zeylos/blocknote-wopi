import { expect, test } from "./fixtures";
import { newPage, uniqueName } from "./helpers";

// Inline HTML in one paragraph: a hostile input. Without the limits on the size of the result, the Yjs state has 18 MB and the page hangs.
const FLOOD = "<a><b>".repeat(Math.floor((256 * 1024 - 64) / 6));
// Many short paragraphs: more blocks than the limit, in less than the size limit of the file.
const PARAGRAPHS = "a\n\n".repeat(20_000);

// One link around 3990 image references, with an address of 200 000 bytes. The file has 224 KB. Each atom copied the address, and the seed had 799 MB.
const COPIES = `[${"![r][]".repeat(3_990)}](https://e.org/${"p".repeat(200_000)})\n\n[r]: u\n`;

for (const [label, text] of [
  ["inline HTML in one paragraph", FLOOD],
  ["many short paragraphs", PARAGRAPHS],
  ["one link that copies a long address into 3990 atoms", COPIES],
] as const) {
  test(`a file with too many elements (${label}) opens as read-only text at once, for every user, and the host bytes never change`, async ({ browser, server }) => {
    const name = uniqueName("complex");
    await server.putFile(name, text);
    const before = await server.fakeState(name);
    const a = await newPage(browser);
    // The default timeout of the expectation (10 s) is the whole budget: the refusal comes from the worker, not from a render.
    await a.page.goto(server.launchUrl("alice", name));
    await expect(a.page.getByTestId("refused-message")).toContainText("too many elements");
    await expect(a.page.getByTestId("refused-text")).toContainText(text.slice(0, 6));
    await expect(a.page.locator(".bn-editor")).toHaveCount(0);
    await expect(a.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
    await expect(a.page.getByTestId("local-notice")).toHaveCount(0);
    // The tab did not build the seed: it still answers.
    expect(await a.page.evaluate(() => 1 + 1)).toBe(2);

    const c = await newPage(browser);
    await c.page.goto(server.launchUrl("carol", name));
    await expect(c.page.getByTestId("refused-message")).toContainText("too many elements");
    await Promise.all([a.context.close(), c.context.close()]);
    const after = await server.fakeState(name);
    expect(after.putCount).toBe(0);
    expect(after.hash).toBe(before.hash);
  });
}
