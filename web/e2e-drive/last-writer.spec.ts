// The last writer disappears after its edit reached our service. The edit must reach Drive in each case.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, type BrowserContext, type Page } from "@playwright/test";
import { DriveUser, storedText, uniqueName, wopiLock, type DriveItem } from "./drive";
import { blockForeignRequests, expect, openEditor, test, typeAndWaitStored, typeAtEnd } from "./fixtures";

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n";
const EDITED = "# Title\n\nFirst paragraph.\n\nSecond paragraph. Last words.\n";
const AGAIN = EDITED.replace("Last words.", "Last words. Again.");
const ARRIVAL_MS = 120_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const editAndWaitPushed = (page: Page) => typeAndWaitStored(page, "Second paragraph.", " Last words.");

/** Seconds from `from` until Drive holds the edit, or -1 after ARRIVAL_MS. */
async function secondsUntilStored(item: DriveItem, from: number, target = EDITED): Promise<number> {
  while (Date.now() - from < ARRIVAL_MS) {
    if ((await storedText(item).catch(() => "")) === target) return Math.round((Date.now() - from) / 100) / 10;
    await pause(500);
  }
  return -1;
}

async function report(way: string, browserName: string, item: DriveItem, seconds: number): Promise<void> {
  await pause(20_000);
  const lock = await wopiLock(item);
  console.log(`RESULT way=${way} browser=${browserName} arrived=${seconds >= 0} seconds=${seconds} lock=${lock === "" ? "released" : "held"}`);
  expect(seconds, `the edit did not reach Drive within ${ARRIVAL_MS / 1000} s`).toBeGreaterThanOrEqual(0);
}

/** The IDs of the processes that run with the profile folder. Only the browser of this test has it. */
function processesOfProfile(profile: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").includes(profile)) pids.push(Number(name));
    } catch {
      // The process ended.
    }
  }
  return pids;
}

async function prepare(context: BrowserContext, user: DriveUser, item: DriveItem): Promise<Page> {
  const page = await context.newPage();
  await openEditor(page, await user.wopiLaunch(item));
  await editAndWaitPushed(page);
  return page;
}

test("control, the page closes", async ({ browser, browserName }) => {
  const alice = await DriveUser.login("lw-page");
  const item = await alice.upload(uniqueName("lw-page"), SOURCE);
  const context = await browser.newContext();
  const page = await prepare(context, alice, item);
  const from = Date.now();
  await page.close();
  await report("page.close", browserName, item, await secondsUntilStored(item, from));
  await context.close();
});

test("the context closes with no page close event", async ({ browser, browserName }) => {
  const alice = await DriveUser.login("lw-context");
  const item = await alice.upload(uniqueName("lw-context"), SOURCE);
  const context = await browser.newContext();
  await prepare(context, alice, item);
  const from = Date.now();
  await context.close();
  await report("context.close", browserName, item, await secondsUntilStored(item, from));
});

test("the browser process is killed", async ({ browserName }) => {
  const alice = await DriveUser.login("lw-kill");
  const item = await alice.upload(uniqueName("lw-kill"), SOURCE);
  const profile = mkdtempSync(join(tmpdir(), "lw-kill-"));
  const context = await (browserName === "firefox" ? firefox : chromium).launchPersistentContext(profile);
  try {
    await blockForeignRequests(context);
    await prepare(context, alice, item);
    const from = Date.now();
    const pids = processesOfProfile(profile);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) process.kill(pid, "SIGKILL");
    await report("kill", browserName, item, await secondsUntilStored(item, from));
  } finally {
    for (const pid of processesOfProfile(profile)) process.kill(pid, "SIGKILL");
    rmSync(profile, { recursive: true, force: true });
  }
});

test("the network goes away and the page stays open", async ({ browser, browserName }) => {
  test.slow();
  test.setTimeout(400_000);
  const alice = await DriveUser.login("lw-offline");
  const item = await alice.upload(uniqueName("lw-offline"), SOURCE);
  const context = await browser.newContext();
  await prepare(context, alice, item);
  const from = Date.now();
  await context.setOffline(true);
  const seconds = await secondsUntilStored(item, from);
  await pause(Math.max(0, 120_000 - (Date.now() - from)));
  await report("offline", browserName, item, seconds);
  await context.close();
});

test("the context closes after a second edit, inside the save interval of the room", async ({ browser, browserName }) => {
  const alice = await DriveUser.login("lw-second");
  const item = await alice.upload(uniqueName("lw-second"), SOURCE);
  const context = await browser.newContext();
  const page = await prepare(context, alice, item);
  expect(await secondsUntilStored(item, Date.now())).toBeGreaterThanOrEqual(0);
  await typeAndWaitStored(page, "Second paragraph. Last words.", " Again.");
  await context.close();
  const from = Date.now();
  await report("second-edit-context.close", browserName, item, await secondsUntilStored(item, from, AGAIN));
});

test("the context closes at once after an edit, before any push", async ({ browser, browserName }) => {
  // Known limit: no client is left to push.
  test.fixme(browserName === "chromium", "A hidden page pushes only after the verified save gate.");
  const alice = await DriveUser.login("lw-at-once");
  const item = await alice.upload(uniqueName("lw-at-once"), SOURCE);
  const context = await browser.newContext();
  const page = await context.newPage();
  await openEditor(page, await alice.wopiLaunch(item));
  await typeAtEnd(page, "Second paragraph.", " Last words.");
  const from = Date.now();
  await context.close();
  await report("at-once-context.close", browserName, item, await secondsUntilStored(item, from));
});
