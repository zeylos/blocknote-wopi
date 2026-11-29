import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { fakeFileId } from "../tests/helpers/server";
import { FAST, blockTexts, caretAtEnd, editorLocator, expectHostText, newPage, newTunedPage, openFile, reserialise, saveAndLeave, status, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

// The row of the table is longer than its header: the editor adds a column, so the check calls the file risky.
const RISKY = "# Doc\n\n| a |\n|---|\n| 1 | 2 |\n\nTail line\n";
const RISKY_EDITED = RISKY.replace("Tail line", "Tail line typed");
const MILD = "# Doc\n\n| a | b |\n|:--|---|\n| 1 | 2 |\n\nTail line\n";
const PLAIN = "# Doc\n\n- one\n- two\n\nTail line\n";
const RISKY_TEXT = "A table near line 3 has a row that is longer than its header.";

const notice = (page: Page, kind: string) => page.getByTestId(`notice-check-${kind}`);
const noEditor = (page: Page) => expect(editorLocator(page)).toHaveAttribute("contenteditable", "false");

async function readOnlyWithMessage(page: Page): Promise<void> {
  await expect(notice(page, "readonly")).toContainText(RISKY_TEXT);
  await expect(notice(page, "readonly")).toContainText("If you edit this file, the editor writes it again and these parts change.");
  await noEditor(page);
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");
}

async function typeAtEnd(page: Page, after: string, text: string): Promise<void> {
  await caretAtEnd(page, after);
  await page.keyboard.type(text);
}

async function closeAll(...contexts: BrowserContext[]): Promise<void> {
  await Promise.all(contexts.map((context) => context.close()));
}

async function seeded(browser: Browser, server: Parameters<typeof openFile>[1], name: string, text: string, user: "alice" | "carol" | "bob" = "alice") {
  await server.putFile(name, text);
  const a = await newPage(browser);
  await openFile(a.page, server, user, name);
  return a;
}

test.describe("a file with a difference opens read-only for each user", () => {
  test("a writer and a second writer see the message, and the host file is not written", async ({ browser, server }) => {
    const name = uniqueName("chk-ro");
    const a = await seeded(browser, server, name, RISKY);
    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    const before = await server.fakeState(name);

    for (const { page } of [a, c]) {
      await readOnlyWithMessage(page);
      await expect(page.getByTestId("check-item")).toHaveCount(1);
      await expect(page.getByTestId("check-accept")).toHaveText("Edit anyway");
      expect(await blockTexts(page)).toContain("Tail line");
      await editorLocator(page).locator(".bn-block-content", { hasText: "Tail line" }).click({ position: { x: 300, y: 8 } });
      await page.keyboard.type("nope");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Backspace");
    }
    await a.page.waitForTimeout(FAST.pushIntervalMs * 4);
    for (const { page } of [a, c]) {
      const st = await status(page);
      expect(st.localUpdates).toBe(0);
      expect(st.unsaved).toBe(false);
      expect(await blockTexts(page)).toContain("Tail line");
    }
    expect((await server.relayInfo(fakeFileId(name)))?.edited).toBe(false);
    await closeAll(a.context, c.context);
    const after = await server.fakeState(name);
    expect(after.putCount).toBe(before.putCount);
    expect(after.hash).toBe(before.hash);
  });

  test("the message lists five changes and then says how many more", async ({ browser, server }) => {
    const name = uniqueName("chk-more");
    const tables = Array.from({ length: 7 }, (_, i) => `| h${i} |\n|---|\n| 1 | 2 |\n`).join("\n");
    const { context, page } = await seeded(browser, server, name, tables);
    await expect(page.getByTestId("check-item")).toHaveCount(5);
    await expect(page.getByTestId("check-more")).toHaveText("and 2 more");
    await expect(page.getByTestId("check-item").first()).toContainText("near line 1 ");
    await closeAll(context);
  });
});

test.describe("Edit anyway", () => {
  test("one writer makes the editor editable for both without a reload, and the saved bytes are the product bytes", async ({ browser, server }) => {
    const name = uniqueName("chk-accept");
    const a = await seeded(browser, server, name, RISKY);
    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    await readOnlyWithMessage(a.page);
    await readOnlyWithMessage(c.page);
    await a.page.evaluate(() => ((window as unknown as { __kept: number }).__kept = 1));
    await c.page.evaluate(() => ((window as unknown as { __kept: number }).__kept = 1));

    await a.page.getByTestId("check-accept").click();
    await waitEditable(a.page);
    await waitEditable(c.page);
    for (const { page } of [a, c]) {
      await expect(notice(page, "readonly")).toHaveCount(0);
      expect(await page.evaluate(() => (window as unknown as { __kept?: number }).__kept)).toBe(1);
    }
    await expect(notice(c.page, "accepted")).toContainText("Alice chose to edit this file.");
    await expect(notice(a.page, "accepted")).toHaveCount(0);

    await typeAtEnd(c.page, "Tail line", " typed");
    await expect.poll(() => blockTexts(a.page)).toContain("Tail line typed");
    await waitServerHolds(c.page);
    await closeAll(a.context);
    await saveAndLeave(c.page);
    await expectHostText(server, name, reserialise(RISKY_EDITED));
    await closeAll(c.context);
  });

  test("the click counts as an edit: the file is written after it, also when nobody types", async ({ browser, server }) => {
    const name = uniqueName("chk-click");
    const a = await seeded(browser, server, name, RISKY);
    const before = await server.fakeState(name);
    await a.page.getByTestId("check-accept").click();
    await waitEditable(a.page);
    await waitServerHolds(a.page);
    await saveAndLeave(a.page);
    await expectHostText(server, name, reserialise(RISKY));
    expect((await server.fakeState(name)).putCount).toBeGreaterThan(before.putCount);
    await closeAll(a.context);
  });

  test("a writer that joins after the click gets an editable editor and a small notice", async ({ browser, server }) => {
    const name = uniqueName("chk-late");
    const a = await seeded(browser, server, name, RISKY);
    await a.page.getByTestId("check-accept").click();
    await waitEditable(a.page);
    await waitServerHolds(a.page);

    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    await waitEditable(c.page);
    await expect(notice(c.page, "readonly")).toHaveCount(0);
    await expect(notice(c.page, "accepted")).toContainText("Alice chose to edit this file.");
    await expect(c.page.getByTestId("check-accept")).toHaveCount(0);
    await expect(c.page.getByTestId("connection")).toHaveAttribute("data-state", /^(saved|saving)$/);
    await c.page.getByTestId("check-close").click();
    await expect(notice(c.page, "accepted")).toHaveCount(0);

    await typeAtEnd(c.page, "Tail line", " typed");
    await waitServerHolds(c.page);
    await closeAll(a.context);
    await saveAndLeave(c.page);
    await expectHostText(server, name, reserialise(RISKY_EDITED));
    await closeAll(c.context);
  });

  test("the message comes back at the next open when no writer accepted", async ({ browser, server }) => {
    const name = uniqueName("chk-solo");
    await server.putFile(name, RISKY);
    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    await readOnlyWithMessage(c.page);
    await closeAll(c.context);
    const again = await newPage(browser);
    await openFile(again.page, server, "alice", name);
    await readOnlyWithMessage(again.page);
    await closeAll(again.context);
  });
});

test.describe("a reader", () => {
  test("sees the message and no button, before and after the click of a writer", async ({ browser, server }) => {
    const name = uniqueName("chk-reader");
    const a = await seeded(browser, server, name, RISKY);
    const b = await newPage(browser);
    await openFile(b.page, server, "bob", name);
    await expect(notice(b.page, "readonly")).toContainText(RISKY_TEXT);
    await expect(b.page.getByTestId("check-accept")).toHaveCount(0);
    await noEditor(b.page);
    await expect(b.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");

    await a.page.getByTestId("check-accept").click();
    await waitEditable(a.page);
    await expect(notice(b.page, "accepted")).toContainText("Alice chose to edit this file.");
    await expect(b.page.getByTestId("check-accept")).toHaveCount(0);
    await expect(notice(b.page, "readonly")).toHaveCount(0);
    await noEditor(b.page);
    await expect(b.page.getByTestId("connection")).toHaveAttribute("data-state", "read-only");

    await typeAtEnd(a.page, "Tail line", " typed");
    await expect.poll(() => blockTexts(b.page)).toContain("Tail line typed");
    expect((await status(b.page)).localUpdates).toBe(0);
    await closeAll(a.context, b.context);
  });
});

test.describe("a mild difference and no difference", () => {
  test("a file with a mild difference is editable, with a notice that closes", async ({ browser, server }) => {
    const name = uniqueName("chk-mild");
    const a = await seeded(browser, server, name, MILD);
    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    for (const { page } of [a, c]) {
      await waitEditable(page);
      await expect(notice(page, "mild")).toContainText("In a table near line 3, a left alignment becomes the default alignment.");
      await expect(page.getByTestId("check-accept")).toHaveCount(0);
      await expect(notice(page, "readonly")).toHaveCount(0);
    }
    await a.page.getByTestId("check-close").click();
    await expect(notice(a.page, "mild")).toHaveCount(0);
    await expect(notice(c.page, "mild")).toBeVisible();

    await typeAtEnd(a.page, "Tail line", " typed");
    await waitServerHolds(a.page);
    await closeAll(c.context);
    await saveAndLeave(a.page);
    await expectHostText(server, name, reserialise(MILD.replace("Tail line", "Tail line typed")));
    await closeAll(a.context);
  });

  test("a mild file that nobody edits is not written", async ({ browser, server }) => {
    const name = uniqueName("chk-mild-noedit");
    const a = await seeded(browser, server, name, MILD);
    const before = await server.fakeState(name);
    await waitEditable(a.page);
    await a.page.waitForTimeout(FAST.pushIntervalMs * 4);
    expect((await status(a.page)).localUpdates).toBe(0);
    await closeAll(a.context);
    const after = await server.fakeState(name);
    expect(after.putCount).toBe(before.putCount);
    expect(after.hash).toBe(before.hash);
  });

  test("a file with no difference shows no notice, and no edit means no write", async ({ browser, server }) => {
    const name = uniqueName("chk-none");
    const a = await seeded(browser, server, name, PLAIN);
    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    const before = await server.fakeState(name);
    for (const { page } of [a, c]) {
      await waitEditable(page);
      await expect(page.locator('[data-testid^="notice-"]')).toHaveCount(0);
      await expect(page.getByTestId("check-accept")).toHaveCount(0);
      await editorLocator(page).locator(".bn-block-content").first().click({ position: { x: 100, y: 8 } });
      for (const key of ["ArrowDown", "ArrowRight", "End", "Home"]) await page.keyboard.press(key);
    }
    await a.page.waitForTimeout(FAST.pushIntervalMs * 4);
    for (const { page } of [a, c]) {
      const st = await status(page);
      expect(st.localUpdates).toBe(0);
      expect(st.unsaved).toBe(false);
    }
    expect((await server.relayInfo(fakeFileId(name)))?.edited).toBe(false);
    await closeAll(a.context, c.context);
    const after = await server.fakeState(name);
    expect(after.putCount).toBe(before.putCount);
    expect(after.hash).toBe(before.hash);
  });
});

test.describe("a check that does not end", () => {
  const WORKER_FILE = /parse\.worker-[^/]+\.js/;
  // The patch drops the second answer of the worker, so the check never ends and the time limit of the page passes.
  const DROP_CHECK = "{const post=self.postMessage.bind(self);self.postMessage=(m,...r)=>{if(m&&typeof m==='object'&&'check' in m&&!('ok' in m))return;return post(m,...r)}}";

  test("opens read-only with the reason `could not check`, and Edit anyway works", async ({ browser, server }) => {
    const name = uniqueName("chk-slow");
    await server.putFile(name, PLAIN);
    const a = await newTunedPage(browser, { parseTimeoutMs: 1500 });
    await a.page.route(WORKER_FILE, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `${DROP_CHECK};${await response.text()}` });
    });
    await openFile(a.page, server, "alice", name);
    await expect(notice(a.page, "readonly")).toContainText("could not check this file");
    await expect(a.page.getByTestId("check-item")).toHaveCount(0);
    await noEditor(a.page);
    const before = await server.fakeState(name);
    await a.page.waitForTimeout(FAST.pushIntervalMs * 4);
    expect((await status(a.page)).localUpdates).toBe(0);
    expect((await server.fakeState(name)).putCount).toBe(before.putCount);

    const c = await newPage(browser);
    await openFile(c.page, server, "carol", name);
    await expect(notice(c.page, "readonly")).toContainText("could not check this file");
    await a.page.getByTestId("check-accept").click();
    await waitEditable(a.page);
    await waitEditable(c.page);
    await typeAtEnd(a.page, "Tail line", " typed");
    await waitServerHolds(a.page);
    await closeAll(c.context);
    await saveAndLeave(a.page);
    await expectHostText(server, name, reserialise(PLAIN.replace("Tail line", "Tail line typed")));
    await closeAll(a.context);
  });
});

test.describe("French text", () => {
  test("the message, the button, and the notice are in French", async ({ browser, server }) => {
    const name = uniqueName("chk-fr");
    await server.putFile(name, RISKY);
    const open = async (user: "alice" | "carol") => {
      const context = await browser.newContext({ locale: "fr-FR" });
      await tune(context);
      const page = await context.newPage();
      await openFile(page, server, user, name);
      return { context, page };
    };
    const a = await open("alice");
    const c = await open("carol");
    for (const { page } of [a, c]) {
      await expect(notice(page, "readonly")).toContainText("Ce fichier s'ouvre en lecture seule.");
      await expect(page.getByTestId("check-item")).toHaveText("Un tableau près de la ligne 3 a une ligne plus longue que son en-tête. L'éditeur ajoute une colonne.");
      await expect(notice(page, "readonly")).toContainText("Si vous modifiez ce fichier, l'éditeur l'écrit de nouveau et ces éléments changent.");
      await expect(page.getByTestId("connection")).toHaveText("Lecture seule");
    }
    await a.page.getByTestId("check-accept").click();
    await waitEditable(c.page);
    await expect(c.page.getByTestId("check-accept")).toHaveCount(0);
    await expect(notice(c.page, "accepted")).toContainText("Alice a choisi de modifier ce fichier.");
    await expect(c.page.getByTestId("check-close")).toHaveText("Fermer");
    await closeAll(a.context, c.context);
  });

  test("a French reader sees the message and the French button text is absent", async ({ browser, server }) => {
    const name = uniqueName("chk-fr-reader");
    const a = await seeded(browser, server, name, RISKY);
    const context = await browser.newContext({ locale: "fr-FR" });
    await tune(context);
    const page = await context.newPage();
    await openFile(page, server, "bob", name);
    await expect(notice(page, "readonly")).toContainText("Une personne qui peut écrire peut choisir de modifier quand même.");
    await expect(page.getByRole("button", { name: "Modifier quand même" })).toHaveCount(0);
    await closeAll(context, a.context);
  });
});
