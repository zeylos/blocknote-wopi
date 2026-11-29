import { DriveUser, uniqueName } from "./drive";
import { expect, expectStored, openAs, test, typeAtEnd } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";

for (const waitMs of [0, 2500]) {
  test(`h: the tab closes ${waitMs} ms after the last key and the edit is stored`, async ({ browser }) => {
    const alice = await DriveUser.login("alice");
    const item = await alice.upload(uniqueName("close"), SOURCE);
    const { context, page } = await openAs(browser, alice, item);
    await typeAtEnd(page, "Second paragraph.", " Last words.");
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    await page.close();
    // The room writes the file 10 s after the last user leaves.
    await expectStored(item, "# Title\n\nFirst paragraph.\n\nSecond paragraph. Last words.\n", 45_000);
    expect((await alice.detail(item)).size).toBe("# Title\n\nFirst paragraph.\n\nSecond paragraph. Last words.\n".length);
    await context.close();
  });
}
