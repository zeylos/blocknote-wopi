import { expect, test } from "./fixtures";
import { fakeFileId } from "../tests/helpers/server";
import { FAST, editorLocator, featureFiles, openFile, readFeature, status, tune, waitEditable } from "./helpers";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

interface Case {
  label: string;
  bytes: Buffer;
}

const cases: Case[] = featureFiles().map((name) => ({ label: `features/${name}`, bytes: readFeature(name) }));

// The first file is read-only after the check at open, the second is editable with a notice. Neither one may write.
cases.push({ label: "check/read-only", bytes: Buffer.from("# Doc\n\n| a |\n|---|\n| 1 | 2 |\n\nTail line\n") });
cases.push({ label: "check/mild", bytes: Buffer.from("# Doc\n\n| a | b |\n|:--|---|\n| 1 | 2 |\n\nTail line\n") });

const foreignDir = process.env.BN_CORPUS_DIR;
if (foreignDir) {
  const files = readdirSync(foreignDir)
    .filter((f) => f.endsWith(".md") && statSync(join(foreignDir, f)).size < 200_000)
    .sort()
    .slice(0, 10);
  for (const f of files) cases.push({ label: `foreign/${f}`, bytes: readFileSync(join(foreignDir, f)) });
}

test.describe("no edit, no write", () => {
  cases.forEach((c, index) => {
    test(c.label, async ({ page, server }) => {
      await tune(page);
      const name = `noedit-${index}.md`;
      await server.putFile(name, c.bytes);
      const before = await server.fakeState(name);
      await openFile(page, server, "alice", name);
      const editor = editorLocator(page);
      if ((await page.getByTestId("refused").count()) > 0) return;
      const readOnly = (await page.getByTestId("notice-check-readonly").count()) > 0;
      if (readOnly) await expect(editor).toHaveAttribute("contenteditable", "false");
      else await waitEditable(page);
      await editor.locator(".bn-block-content").first().click({ position: { x: 120, y: 8 } });
      for (const key of ["ArrowDown", "ArrowDown", "ArrowRight", "ArrowRight", "ArrowUp", "ArrowLeft", "End", "Home"]) await page.keyboard.press(key);
      await editor.locator(".bn-block-content").first().dblclick({ timeout: 3000 }).catch(() => undefined);
      await page.keyboard.press("Shift+ArrowRight");
      await page.mouse.wheel(0, 600);
      await page.mouse.wheel(0, -600);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(FAST.pushIntervalMs * 4);
      const st = await status(page);
      expect(st.localUpdates, "the client sent updates").toBe(0);
      expect(st.unsaved).toBe(false);
      const info = await server.relayInfo(fakeFileId(name));
      expect(info?.edited, "the relay saw an edit").toBe(false);
      await page.close();
      const after = await server.fakeState(name);
      expect(after.putCount).toBe(0);
      expect(after.hash).toBe(before.hash);
    });
  });
});
