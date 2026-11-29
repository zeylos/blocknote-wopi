import { expect, test } from "./fixtures";
import { fakeFileId } from "../tests/helpers/server";
import { FAST, editorLocator, openFile, status, tune, waitEditable } from "./helpers";
import { editorFileBytes, txtFeatureCases, txtRealCases } from "./txtHelpers";
import { txtProfile } from "../src/profiles/txt";

// A real browser measurement: the blocks of the live editor must write the exact bytes of the file, and nobody must write.

const features = txtFeatureCases();
const real = txtRealCases();
const GROUP = 10;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

test.describe("txt: no edit, no write, and the editor holds the bytes of the file", () => {
  features.forEach((c, index) => {
    test(c.label, async ({ page, server }) => {
      await tune(page);
      const name = `txt-noedit-${index}.txt`;
      await server.putFile(name, c.bytes);
      const before = await server.fakeState(name);
      await openFile(page, server, "alice", name);
      const parsed = txtProfile.parse(new Uint8Array(c.bytes));
      if (!parsed.ok) {
        await expect(page.getByTestId("refused")).toBeVisible();
        return;
      }
      await waitEditable(page);
      await expect(page.locator('[data-testid^="notice-check"]')).toHaveCount(0);
      const editor = editorLocator(page);
      await editor.locator(".bn-block-content").first().click({ position: { x: 4, y: 8 } });
      for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight", "ArrowUp", "ArrowLeft", "End", "Home", "Shift+ArrowRight"]) await page.keyboard.press(key);
      await page.mouse.wheel(0, 600);
      await page.mouse.wheel(0, -600);
      await page.waitForFunction(() => window.__blocknoteWopi?.editor !== undefined);
      await page.waitForTimeout(FAST.pushIntervalMs * 4);
      const st = await status(page);
      expect(st.localUpdates, "the client sent updates").toBe(0);
      expect(st.unsaved).toBe(false);
      const info = await server.relayInfo(fakeFileId(name));
      expect(info?.edited, "the relay saw an edit").toBe(false);
      expect(hex(await editorFileBytes(page, new Uint8Array(c.bytes))), "the live editor writes other bytes than the file").toBe(hex(new Uint8Array(c.bytes)));
      await page.close();
      const after = await server.fakeState(name);
      expect(after.putCount).toBe(0);
      expect(after.hash).toBe(before.hash);
    });
  });

  const groups: (typeof real)[] = [];
  for (let i = 0; i < real.length; i += GROUP) groups.push(real.slice(i, i + GROUP));
  groups.forEach((group, index) => {
    test(`foreign files ${index + 1} of ${groups.length}: ${group[0]!.label} ...`, async ({ page, server }) => {
      test.setTimeout(group.length * 30_000);
      await tune(page);
      const problems: string[] = [];
      for (const [offset, c] of group.entries()) {
        const name = `txt-real-${index}-${offset}.txt`;
        await server.putFile(name, c.bytes);
        const parsed = txtProfile.parse(new Uint8Array(c.bytes));
        await openFile(page, server, "alice", name);
        if (!parsed.ok) {
          if ((await page.getByTestId("refused").count()) === 0) problems.push(`${c.label}: a refused file shows no refused view`);
          continue;
        }
        await waitEditable(page);
        await page.waitForFunction(() => window.__blocknoteWopi?.editor !== undefined);
        await page.waitForTimeout(FAST.pushIntervalMs * 2);
        if ((await page.locator('[data-testid^="notice-check"]').count()) > 0) problems.push(`${c.label}: a check notice shows`);
        const st = await status(page);
        if (st.localUpdates !== 0 || st.unsaved) problems.push(`${c.label}: the client sent updates`);
        const info = await server.relayInfo(fakeFileId(name));
        if (info?.edited) problems.push(`${c.label}: the relay saw an edit`);
        const written = await editorFileBytes(page, new Uint8Array(c.bytes));
        if (hex(written) !== hex(new Uint8Array(c.bytes))) problems.push(`${c.label}: the live editor writes other bytes than the file`);
      }
      await page.close();
      for (const [offset, c] of group.entries()) {
        const state = await server.fakeState(`txt-real-${index}-${offset}.txt`);
        if (state.putCount !== 0) problems.push(`${c.label}: the page wrote the file`);
      }
      expect(problems).toEqual([]);
    });
  });
});
