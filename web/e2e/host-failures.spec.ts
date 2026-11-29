import { test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { startFakeHost, startServer, type FakeHostProcess, type RunningServer } from "../tests/helpers/server";
import { FAST_SAVE, blockForeignRequests, expect } from "./fixtures";
import { assetEntries, assetFile, docsHostBytes, documentOfHost, documentText, imageBlocks, parsedBlocks, pngBytes, shownImages, waitForHostDocument } from "./docsHelpers";
import { FAST, blockTexts, caretAtEnd, editorLocator, expectHostText, hostText, tune, uniqueName, waitEditable, waitServerHolds } from "./helpers";

const BASE = "# T\n\nbase\n";
const TITLE_AND = (text: string) => ["T", text];
const NOT_SAVED_TEXT_ACCESS_LOST =
  "The server cannot save. Your session ended, or you lost access to the file (for example, the file is in the trash). Copy your changes.";

interface Env {
  host: FakeHostProcess;
  server: RunningServer;
}

async function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  const host = await startFakeHost();
  const server = await startServer({ webdist: true, save: FAST_SAVE, host });
  try {
    await fn({ host, server });
  } finally {
    await server.stop();
    await host.stop();
  }
}

interface Seen {
  notices: string[];
  states: string[];
}

interface Pg {
  context: BrowserContext;
  page: Page;
  /** The host access token of the launch, as the browser posted it. */
  token: () => string;
  /** Each notice and each save label that the page showed since it opened. */
  seen: () => Promise<Seen>;
}

/** The page records each notice and each save label that it shows, so a test sees a short-lived state too. */
function recordSeen(): void {
  const seen = { notices: new Set<string>(), states: new Set<string>() };
  (window as unknown as { __seen: typeof seen }).__seen = seen;
  const scan = () => {
    for (const el of document.querySelectorAll('[data-testid^="notice-"]')) seen.notices.add(el.getAttribute("data-testid")!.replace("notice-", ""));
    const state = document.querySelector('[data-testid="connection"]')?.getAttribute("data-state");
    if (state) seen.states.add(state);
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "data-testid"] });
}

async function openPage(browser: Browser, env: Env, user: "alice" | "bob" | "carol", file: string): Promise<Pg> {
  const context = await browser.newContext();
  await blockForeignRequests(context);
  await tune(context, FAST);
  await context.addInitScript(recordSeen);
  const page = await context.newPage();
  let token = "";
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/launch")) token = new URLSearchParams(request.postData() ?? "").get("access_token") ?? "";
  });
  await page.goto(env.server.launchUrl(user, file));
  await expect(editorLocator(page)).toBeVisible({ timeout: 25_000 });
  if (user === "bob") await expect(label(page)).toHaveAttribute("data-state", "read-only");
  else await waitEditable(page);
  return {
    context,
    page,
    token: () => token,
    seen: () => page.evaluate(() => {
      const s = (window as unknown as { __seen: { notices: Set<string>; states: Set<string> } }).__seen;
      return { notices: [...s.notices], states: [...s.states] };
    }),
  };
}

const label = (page: Page) => page.getByTestId("connection");
const notice = (page: Page, kind: string) => page.getByTestId(`notice-${kind}`);
const expectState = (page: Page, state: string, timeout = 15_000) => expect(label(page)).toHaveAttribute("data-state", state, { timeout });

/** Types into the block that ends with `anchor`. */
async function addText(page: Page, anchor: string, text: string): Promise<void> {
  await caretAtEnd(page, anchor);
  await page.keyboard.insertText(text);
}

/** Waits until the relay holds each update of the page. The host save can still wait. */
async function waitAcked(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = window.__blocknoteWopi!.client.status;
        return s.localUpdates > 0 && s.unacked === 0;
      }),
    )
    .toBe(true);
}

/** Opens the file, makes one edit, and waits until the host holds it. */
async function openSaved(browser: Browser, env: Env, file: string, anchor = "base", added = " one"): Promise<Pg> {
  const pg = await openPage(browser, env, "alice", file);
  await addText(pg.page, anchor, added);
  await waitServerHolds(pg.page);
  await expectHostText(env.server, file, BASE.replace("base", `base${added}`));
  return pg;
}

async function closeAll(...pgs: Pg[]): Promise<void> {
  for (const pg of pgs) await pg.context.close();
}

const putCount = async (env: Env, file: string) => (await env.host.fakeState(file)).putCount;

test.describe("host failures seen by a user", () => {
  test("1. a lock that expires at the host is taken again by the next save, and the user sees only saved", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-expire");
      await env.host.putFile(file, BASE);
      const a = await openSaved(browser, env, file);
      expect(await env.host.lockValue(file)).not.toBe("");
      await env.host.expireLock(file);
      expect(await env.host.lockValue(file)).toBe("");
      await env.host.resetCalls(file);
      await addText(a.page, "base one", " two");
      await expectHostText(env.server, file, "# T\n\nbase one two\n");
      await expectState(a.page, "saved");
      expect(await env.host.lockValue(file)).not.toBe("");
      expect((await env.host.calls(file)).Lock + (await env.host.calls(file)).UnlockAndRelock).toBeGreaterThanOrEqual(1);
      await expect(notice(a.page, "conflict")).toHaveCount(0);
      await expect(notice(a.page, "save-stalled")).toHaveCount(0);
      const seen = await a.seen();
      expect(seen.notices).toEqual([]);
      expect(seen.states).not.toContain("not-saved");
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
      await closeAll(a);
    });
  });

  test.describe("2. a foreign lock with no change of the file", () => {
    async function foreignLocked(browser: Browser, env: Env) {
      const file = uniqueName("hf-flock");
      await env.host.putFile(file, BASE);
      const a = await openSaved(browser, env, file);
      const before = await env.host.fakeState(file);
      await env.host.foreignLock(file);
      await env.host.resetCalls(file);
      await addText(a.page, "base one", " two");
      await expect(notice(a.page, "conflict")).toHaveAttribute("data-reason", "foreign-lock");
      await expectState(a.page, "not-saved");
      await expect(a.page.getByTestId("conflict-keep")).toBeVisible();
      await expect(a.page.getByTestId("conflict-reload")).toBeVisible();
      expect((await env.host.fakeState(file)).hash).toBe(before.hash);
      expect(await putCount(env, file)).toBe(before.putCount);
      return { file, a, before };
    }

    test("keep my version takes the lock over and writes", async ({ browser }) => {
      await withEnv(async (env) => {
        const { file, a, before } = await foreignLocked(browser, env);
        await a.page.getByTestId("conflict-keep").click();
        await expect(notice(a.page, "conflict")).toHaveCount(0);
        await expectHostText(env.server, file, "# T\n\nbase one two\n");
        await expectState(a.page, "saved");
        expect(await putCount(env, file)).toBe(before.putCount + 1);
        expect(await env.host.lockValue(file)).not.toBe("foreign-editor-lock");
        expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
        await closeAll(a);
      });
    });

    test("load the host version drops the page content and shows the host file", async ({ browser }) => {
      await withEnv(async (env) => {
        const { file, a, before } = await foreignLocked(browser, env);
        await a.page.getByTestId("conflict-reload").click();
        await expect(notice(a.page, "conflict")).toHaveCount(0);
        await expect.poll(() => blockTexts(a.page)).toEqual(TITLE_AND("base one"));
        expect((await env.host.fakeState(file)).hash).toBe(before.hash);
        expect(await hostText(env.server, file)).toBe("# T\n\nbase one\n");
        await expectState(a.page, "saved");
        await closeAll(a);
      });
    });
  });

  test.describe("3. the file changes on the host from outside between two saves", () => {
    const OUTSIDE = "# T\n\noutside\n";

    async function changed(browser: Browser, env: Env, withSecondPage = false) {
      const file = uniqueName("hf-outside");
      await env.host.putFile(file, BASE);
      const a = await openSaved(browser, env, file);
      const b = withSecondPage ? await openPage(browser, env, "carol", file) : undefined;
      await env.host.putFile(file, OUTSIDE);
      const outside = await env.host.fakeState(file);
      await env.host.resetCalls(file);
      await addText(a.page, "base one", " two");
      await expect(notice(a.page, "conflict")).toHaveAttribute("data-reason", "host-changed");
      await expectState(a.page, "not-saved");
      await expect(a.page.getByTestId("conflict-keep")).toBeVisible();
      await expect(a.page.getByTestId("conflict-reload")).toBeVisible();
      return { file, a, b, outside };
    }

    test("the save writes nothing; keep writes the page content one time; a second outside change gives a new conflict", async ({ browser }) => {
      await withEnv(async (env) => {
        const { file, a, outside } = await changed(browser, env);
        await a.page.waitForTimeout(1500);
        expect((await env.host.calls(file)).PutFile).toBe(0);
        expect((await env.host.fakeState(file)).hash).toBe(outside.hash);

        await a.page.getByTestId("conflict-keep").click();
        await expect(notice(a.page, "conflict")).toHaveCount(0);
        await expectHostText(env.server, file, "# T\n\nbase one two\n");
        await expectState(a.page, "saved");
        await a.page.waitForTimeout(1000);
        expect((await env.host.calls(file)).PutFile).toBe(1);
        expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));

        await env.host.putFile(file, "# T\n\nsecond outside\n");
        const second = await env.host.fakeState(file);
        await addText(a.page, "base one two", " three");
        await expect(notice(a.page, "conflict")).toHaveAttribute("data-reason", "host-changed");
        await a.page.waitForTimeout(1000);
        expect((await env.host.calls(file)).PutFile).toBe(1);
        expect((await env.host.fakeState(file)).hash).toBe(second.hash);
        await closeAll(a);
      });
    });

    test("load the host version gives the new content to each page", async ({ browser }) => {
      await withEnv(async (env) => {
        const { file, a, b, outside } = await changed(browser, env, true);
        await expect(notice(b!.page, "conflict")).toHaveAttribute("data-reason", "host-changed");
        await a.page.getByTestId("conflict-reload").click();
        for (const pg of [a, b!]) {
          await expect(notice(pg.page, "conflict")).toHaveCount(0);
          await expect.poll(() => blockTexts(pg.page)).toEqual(TITLE_AND("outside"));
          await expectState(pg.page, "saved");
        }
        expect((await env.host.fakeState(file)).hash).toBe(outside.hash);
        expect((await env.host.calls(file)).PutFile).toBe(0);
        await closeAll(a, b!);
      });
    });
  });

  test.describe("4. the same for a .docs file with an image", () => {
    const imageA = assetFile(pngBytes([200, 0, 0]), "png");
    const imageB = assetFile(pngBytes([0, 0, 200]), "png");
    const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const image = (id: string, name: string) => ({ type: "image", props: { url: `asset:${id}`, name } });
    const mine = () => docsHostBytes(documentText([para("base"), image(imageA.id, "a.png")]), { assets: [imageA] });
    const foreign = () => docsHostBytes(documentText([para("foreign"), image(imageB.id, "b.png")]), { assets: [imageB] });

    test("keep writes an archive with the text and the image of the page", async ({ browser }) => {
      await withEnv(async (env) => {
        const file = uniqueName("hf-docs", "docs");
        await env.host.putFile(file, mine());
        const a = await openPage(browser, env, "alice", file);
        await expect.poll(async () => (await shownImages(a.page))[0]?.width ?? 0).toBeGreaterThan(0);
        await addText(a.page, "base", " one");
        await waitForHostDocument(env.server, file, (json) => json.includes("base one"));
        await env.host.putFile(file, foreign());
        const outside = await env.host.fakeState(file);
        await env.host.resetCalls(file);
        await addText(a.page, "base one", " two");
        await expect(notice(a.page, "conflict")).toHaveAttribute("data-reason", "host-changed");
        await a.page.waitForTimeout(1000);
        expect((await env.host.calls(file)).PutFile).toBe(0);
        expect((await env.host.fakeState(file)).hash).toBe(outside.hash);

        await a.page.getByTestId("conflict-keep").click();
        await expect(notice(a.page, "conflict")).toHaveCount(0);
        const { archive } = await waitForHostDocument(env.server, file, (json) => json.includes("base one two"), 15_000);
        expect(assetEntries(archive)).toEqual([imageA.entry]);
        const json = JSON.stringify(parsedBlocks(documentOfHost(archive)));
        expect(json).toContain(`asset:${imageA.id}`);
        expect(json).not.toContain("foreign");
        expect((await env.host.calls(file)).PutFile).toBe(1);
        expect((await imageBlocks(a.page)).map((block) => block.props.url)).toEqual([`asset:${imageA.id}`]);
        await closeAll(a);
      });
    });
  });

  test.describe("5. the file goes to the trash as its owner sees it", () => {
    // reported: Drive keeps UserCanWrite true in CheckFileInfo, and each write call answers 401 (the file in the trash).
    // not reported: CheckFileInfo says UserCanWrite false (the permission is gone, the user can only read).
    for (const reported of [true, false]) {
      const variant = reported ? "CheckFileInfo still says UserCanWrite true" : "CheckFileInfo says UserCanWrite false";

      async function trashed(browser: Browser, env: Env) {
        const file = uniqueName("hf-trash");
        await env.host.putFile(file, BASE);
        const a = await openSaved(browser, env, file);
        const before = await env.host.fakeState(file);
        await env.host.setCanWrite(false, { file, reported });
        await env.host.resetCalls(file);
        await addText(a.page, "base one", " two");
        await expect(notice(a.page, "save-stalled")).toHaveAttribute("data-reason", "no-write-access");
        await expectState(a.page, "not-saved");
        await expect(a.page.getByTestId("copy-version")).toBeVisible();
        await expect(a.page.getByTestId("conflict-keep")).toHaveCount(0);
        await expect(a.page.getByTestId("conflict-reload")).toHaveCount(0);
        await a.page.waitForTimeout(1500);
        expect((await env.host.calls(file)).PutFile).toBe(0);
        expect((await env.host.fakeState(file)).hash).toBe(before.hash);
        expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
        return { file, a };
      }

      test(`${variant}: the access comes back and a fresh session of the user makes the save work`, async ({ browser }) => {
        await withEnv(async (env) => {
          const { file, a } = await trashed(browser, env);
          await env.host.setCanWrite(true, { file });
          const again = await openPage(browser, env, "alice", file);
          await expectHostText(env.server, file, "# T\n\nbase one two\n");
          await expect(notice(a.page, "save-stalled")).toHaveCount(0);
          await expectState(a.page, "saved");
          expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
          expect(await blockTexts(again.page)).toEqual(TITLE_AND("base one two"));
          await closeAll(a, again);
        });
      });

      // The room skips a token for 2 minutes (failedTokenTTL) after a 401 and drops its write flag until the next push.
      // The retry after that follows the back-off of a failed save (up to 5 min), so the wait has no fixed end.
      if (reported) {
        test(`${variant}: the access comes back and the same page saves after its next edit and the end of the waits`, async ({ browser }) => {
          // The room skips a token for 2 minutes after a 401, and the retry follows a back-off of up to 5 minutes.
          test.skip(!process.env.BN_E2E_SLOW, "a test of 4 to 6 minutes: set BN_E2E_SLOW=1");
          test.slow();
          test.setTimeout(480_000);
          await withEnv(async (env) => {
            const { file, a } = await trashed(browser, env);
            await env.host.setCanWrite(true, { file });
            await a.page.waitForTimeout(130_000);
            await addText(a.page, "base one two", " three");
            await expect.poll(() => hostText(env.server, file), { timeout: 250_000, intervals: [1000, 2000] }).toBe("# T\n\nbase one two three\n");
            await expect(notice(a.page, "save-stalled")).toHaveCount(0);
            await expectState(a.page, "saved");
            await closeAll(a);
          });
        });
      }
    }
  });

  test("6. the token of the only writer expires; a second user with a valid token joins and saves the edits of both", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-token");
      await env.host.putFile(file, "# T\n\nbase\n\nother\n");
      const a = await openPage(browser, env, "alice", file);
      expect(a.token()).not.toBe("");
      await env.host.expireToken(a.token());
      await env.host.resetCalls(file);
      await addText(a.page, "base", " alice");
      await expect(notice(a.page, "save-stalled")).toHaveAttribute("data-reason", "access-lost");
      await expect(notice(a.page, "save-stalled")).toContainText(NOT_SAVED_TEXT_ACCESS_LOST);
      await expectState(a.page, "not-saved");
      await expect(a.page.getByTestId("copy-version")).toBeVisible();
      expect(await hostText(env.server, file)).toBe("# T\n\nbase\n\nother\n");
      expect((await env.host.calls(file)).PutFile).toBe(0);
      expect(await blockTexts(a.page)).toEqual([...TITLE_AND("base alice"), "other"]);

      const c = await openPage(browser, env, "carol", file);
      await expect.poll(() => blockTexts(c.page)).toContain("base alice");
      await addText(c.page, "other", " carol");
      await expectHostText(env.server, file, "# T\n\nbase alice\n\nother carol\n");
      await expect(notice(a.page, "save-stalled")).toHaveCount(0);
      await expectState(a.page, "saved");
      await expectState(c.page, "saved");
      expect(await blockTexts(a.page)).toEqual([...TITLE_AND("base alice"), "other carol"]);
      await closeAll(a, c);
    });
  });

  test("7a. a host that answers 503 three times gives no notice, and each edit reaches the host", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-503");
      await env.host.putFile(file, BASE);
      const a = await openPage(browser, env, "alice", file);
      await env.host.failNext("PutFile", 503, 3, file);
      await env.host.resetCalls(file);
      await addText(a.page, "base", " one");
      await expect.poll(async () => (await env.host.calls(file)).PutFile, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
      expect(await hostText(env.server, file)).toBe(BASE);
      await expect(notice(a.page, "save-stalled")).toHaveCount(0);
      await expectHostText(env.server, file, "# T\n\nbase one\n");
      await addText(a.page, "base one", " two");
      await expectHostText(env.server, file, "# T\n\nbase one two\n");
      await expectState(a.page, "saved");
      expect((await a.seen()).notices).toEqual([]);
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
      await closeAll(a);
    });
  });

  // No knob shortens the window of 60 s (saveStalledWindow in internal/room/manager.go is a constant).
  // The state is shown at the first failed save after 60 s, and the retry after that waits up to 64 s.
  test("7b. after 60 s of failed saves the reason host-error shows, and it ends after the first success", async ({ browser }) => {
    test.slow();
    test.setTimeout(300_000);
    await withEnv(async (env) => {
      const file = uniqueName("hf-stall");
      await env.host.putFile(file, BASE);
      const a = await openPage(browser, env, "alice", file);
      await env.host.failNext("PutFile", 503, 1000, file);
      const start = Date.now();
      await addText(a.page, "base", " one");
      await expect.poll(async () => (await env.host.calls(file)).PutFile).toBeGreaterThanOrEqual(2);
      await a.page.waitForTimeout(25_000);
      await expect(notice(a.page, "save-stalled")).toHaveCount(0);
      await expect(notice(a.page, "save-stalled")).toHaveAttribute("data-reason", "host-error", { timeout: 60_000 });
      expect(Date.now() - start).toBeGreaterThanOrEqual(58_000);
      await expectState(a.page, "not-saved");
      await expect(a.page.getByTestId("copy-version")).toHaveCount(0);
      expect(await hostText(env.server, file)).toBe(BASE);

      await env.host.failNext("PutFile", 0, 0, file);
      await expectHostText(env.server, file, "# T\n\nbase one\n");
      await expect(notice(a.page, "save-stalled")).toHaveCount(0);
      await expectState(a.page, "saved");
      await addText(a.page, "base one", " two");
      await expectHostText(env.server, file, "# T\n\nbase one two\n");
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
      await closeAll(a);
    });
  });

  test("8. a host that answers 413 gives the reason too-large at once, with the copy control", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-413");
      await env.host.putFile(file, BASE);
      const a = await openPage(browser, env, "alice", file);
      await env.host.failNext("PutFile", 413, 1000, file);
      await addText(a.page, "base", " one");
      await expect(notice(a.page, "save-stalled")).toHaveAttribute("data-reason", "too-large");
      await expectState(a.page, "not-saved");
      await expect(a.page.getByTestId("copy-version")).toBeVisible();
      await expect(a.page.getByTestId("conflict-keep")).toHaveCount(0);
      expect(await hostText(env.server, file)).toBe(BASE);
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one"));
      await closeAll(a);
    });
  });

  test("9. a slow host: no notice and no not-saved label, and an edit during the slow save is in the next save", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-slow");
      await env.host.putFile(file, BASE);
      const a = await openPage(browser, env, "alice", file);
      await env.host.delay("PutFile", 5000, file);
      await env.host.resetCalls(file);
      await addText(a.page, "base", " one");
      await expect.poll(async () => (await env.host.calls(file)).PutFile, { timeout: 10_000 }).toBe(1);
      await waitAcked(a.page);
      await addText(a.page, "base one", " two");
      await waitAcked(a.page);
      await a.page.waitForTimeout(1500);
      expect(await hostText(env.server, file)).toBe(BASE);
      await expectHostText(env.server, file, "# T\n\nbase one\n");
      await env.host.delay("PutFile", 0, file);
      await expectHostText(env.server, file, "# T\n\nbase one two\n");
      await expectState(a.page, "saved");
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));
      const seen = await a.seen();
      expect(seen.notices).toEqual([]);
      expect(seen.states).not.toContain("not-saved");
      await closeAll(a);
    });
  });

  test("10. a change from outside while the server is down: the pages get the new content and no notice of lost changes", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-down");
      await env.host.putFile(file, BASE);
      const a = await openSaved(browser, env, file);
      const c = await openPage(browser, env, "carol", file);
      await expect.poll(() => blockTexts(c.page)).toEqual(TITLE_AND("base one"));
      await expectState(c.page, "saved");
      await env.server.kill();
      await expectState(a.page, "offline");
      await env.host.putFile(file, "# T\n\noutside\n");
      const outside = await env.host.fakeState(file);
      await env.host.resetCalls(file);
      await env.server.start({ restoreWindowMs: 3000 });
      for (const pg of [a, c]) {
        await expect.poll(() => blockTexts(pg.page), { timeout: 40_000 }).toEqual(TITLE_AND("outside"));
        await expect(label(pg.page)).toHaveAttribute("data-state", /^(saved|saving)$/, { timeout: 20_000 });
        await expect(notice(pg.page, "discarded")).toHaveCount(0);
        await expect(notice(pg.page, "fatal")).toHaveCount(0);
        await expect(notice(pg.page, "conflict")).toHaveCount(0);
        expect((await pg.seen()).notices).not.toContain("discarded");
      }
      await a.page.waitForTimeout(1500);
      expect((await env.host.calls(file)).PutFile).toBe(0);
      expect((await env.host.fakeState(file)).hash).toBe(outside.hash);
      await closeAll(a, c);
    });
  });

  // No knob shortens the lock refresh interval (LockRefreshInterval is 10 min in internal/hostadapter), so a failed
  // RefreshLock cannot be reached in a browser test. The test uses the same back-off on a failing check, which a
  // refresh shares with a save.
  test("11. a failing host is not called each 2 s, and the save works again after the failures", async ({ browser }) => {
    await withEnv(async (env) => {
      const file = uniqueName("hf-backoff");
      await env.host.putFile(file, BASE);
      const a = await openSaved(browser, env, file);
      await env.host.failNext("RefreshLock", 503, 100, file);
      await env.host.resetCalls(file);
      await a.page.waitForTimeout(3000);
      const idle = await env.host.calls(file);
      expect(Object.values(idle).reduce((sum, n) => sum + n, 0)).toBe(0);

      await env.host.failNext("CheckFileInfo", 503, 1000, file);
      await addText(a.page, "base one", " two");
      await a.page.waitForTimeout(10_000);
      const calls = await env.host.calls(file);
      expect(calls.CheckFileInfo).toBeGreaterThanOrEqual(2);
      expect(calls.CheckFileInfo).toBeLessThanOrEqual(5);
      expect(calls.PutFile).toBe(0);
      expect(await hostText(env.server, file)).toBe("# T\n\nbase one\n");
      expect(await blockTexts(a.page)).toEqual(TITLE_AND("base one two"));

      await env.host.failNext("CheckFileInfo", 0, 0, file);
      await expectHostText(env.server, file, "# T\n\nbase one two\n");
      await expectState(a.page, "saved");
      expect((await a.seen()).notices).toEqual([]);
      await closeAll(a);
    });
  });

  test.describe("12. no edit, no write", () => {
    for (const user of ["alice", "bob"] as const) {
      test(`a ${user === "bob" ? "reader" : "writer"} that never edits causes no write, no lock take-over, and no notice (foreign lock)`, async ({ browser }) => {
        await withEnv(async (env) => {
          const file = uniqueName("hf-noedit-lock");
          await env.host.putFile(file, BASE);
          const before = await env.host.fakeState(file);
          const a = await openPage(browser, env, user, file);
          await env.host.foreignLock(file);
          await a.page.waitForTimeout(2500);
          await env.host.resetCalls(file);
          await a.page.waitForTimeout(2500);
          const calls = await env.host.calls(file);
          expect(calls.PutFile).toBe(0);
          expect(calls.Lock + calls.UnlockAndRelock).toBe(0);
          expect(await env.host.lockValue(file)).toBe("foreign-editor-lock");
          expect((await env.host.fakeState(file)).hash).toBe(before.hash);
          expect(await putCount(env, file)).toBe(before.putCount);
          expect((await a.seen()).notices).toEqual([]);
          expect(await blockTexts(a.page)).toEqual(TITLE_AND("base"));
          await closeAll(a);
        });
      });

      test(`a ${user === "bob" ? "reader" : "writer"} that never edits causes no write and no notice (change from outside)`, async ({ browser }) => {
        await withEnv(async (env) => {
          const file = uniqueName("hf-noedit-change");
          await env.host.putFile(file, BASE);
          const a = await openPage(browser, env, user, file);
          await env.host.putFile(file, "# T\n\noutside\n");
          const outside = await env.host.fakeState(file);
          await env.host.resetCalls(file);
          await a.page.waitForTimeout(3000);
          const calls = await env.host.calls(file);
          expect(calls.PutFile).toBe(0);
          expect(calls.Lock + calls.UnlockAndRelock).toBe(0);
          expect((await env.host.fakeState(file)).hash).toBe(outside.hash);
          expect((await a.seen()).notices).toEqual([]);
          await closeAll(a);
        });
      });
    }
  });
});
