import { test as base, expect, type Browser, type BrowserContext, type ConsoleMessage, type Page, type Request } from "@playwright/test";
import { blockTexts, caretAtEnd, editorLocator, waitEditable } from "../e2e/helpers";
import { DriveUser, storedText, type DriveItem, type WopiLaunch } from "./drive";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Aborts each request to a host other than the local machine, so that no test reaches the internet. */
export async function blockForeignRequests(context: BrowserContext): Promise<void> {
  await context.route(
    (url) => /^https?:$/.test(url.protocol) && !LOCAL_HOSTS.has(url.hostname),
    (route) => route.abort("blockedbyclient"),
  );
}

// The guard covers `page`, `context`, and each context from `browser.newContext()`.
export const test = base.extend<{ networkGuard: void; context: BrowserContext }>({
  networkGuard: [
    async ({ browser }, use) => {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        await blockForeignRequests(context);
        return context;
      };
      await use();
      browser.newContext = newContext;
    },
    { auto: true },
  ],
  context: async ({ context, networkGuard }, use) => {
    void networkGuard;
    await blockForeignRequests(context);
    await use(context);
  },
});

export { expect };

/** The page that Drive builds: a form with the access token, posted to the launch URL. */
export function launchFormHtml(launch: WopiLaunch, target = "_self"): string {
  const esc = (v: string | number) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return (
    `<form id="f" method="post" action="${esc(launch.launchUrl)}" target="${target}">` +
    `<input type="hidden" name="access_token" value="${esc(launch.accessToken)}">` +
    `<input type="hidden" name="access_token_ttl" value="${esc(launch.accessTokenTtl)}"></form>`
  );
}

const READY = /^(saved|saving|read-only)$/;

/** Posts the launch form in the page. */
export async function submitLaunch(page: Page, launch: WopiLaunch): Promise<void> {
  await page.setContent(`<!doctype html><html><body>${launchFormHtml(launch)}</body></html>`);
  // A direct submit races with setContent.
  await page.evaluate(() => setTimeout(() => (document.getElementById("f") as HTMLFormElement).submit(), 0));
}

/** Posts the launch form in the page and waits until the document shows. */
export async function openEditor(page: Page, launch: WopiLaunch): Promise<void> {
  await submitLaunch(page, launch);
  await waitDocument(page);
}

export async function waitDocument(page: Page): Promise<void> {
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", READY, { timeout: 30_000 });
  await expect(editorLocator(page).or(page.getByTestId("refused"))).toBeVisible();
}

/** Collects each console message that reports a content security policy problem, in each frame. */
export async function watchPolicy(page: Page): Promise<() => string[]> {
  const messages: string[] = [];
  page.on("console", (m: ConsoleMessage) => {
    if (/content security policy|refused to|violat/i.test(m.text())) messages.push(`${m.type()}: ${m.text()}`);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => console.error(`violation ${e.violatedDirective} ${e.blockedURI}`));
  });
  return () => messages;
}

export interface Session {
  context: BrowserContext;
  page: Page;
  /** The content security policy problems that the page reported so far. */
  problems: () => string[];
}

/** Opens a new browser context for the user and the editor of the item in it. */
export async function openAs(browser: Browser, user: DriveUser, item: DriveItem): Promise<Session> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = await watchPolicy(page);
  await openEditor(page, await user.wopiLaunch(item));
  return { context, page, problems };
}

/** Adds text at the end of the block that starts with `after`. */
export async function typeAtEnd(page: Page, after: string, text: string): Promise<void> {
  await waitEditable(page);
  await caretAtEnd(page, after);
  await page.keyboard.type(text);
}

/** Starts to wait for a push that begins after the last key and gets 204: the service stored the file. Call `done` after the last key. */
export function watchStoredPush(page: Page): { done: () => Promise<void> } {
  const started = new Set<Request>();
  let typed = false;
  const isPush = (r: Request) => r.method() === "PUT" && new URL(r.url()).pathname === "/api/file";
  page.on("request", (r) => {
    if (typed && isPush(r)) started.add(r);
  });
  const stored = page.waitForResponse((r) => started.has(r.request()) && r.status() === 204, { timeout: 30_000 });
  stored.catch(() => {});
  return {
    done: async () => {
      typed = true;
      await stored;
    },
  };
}

/** Types the text, then waits for a push that started after the last key and got 204: the service stored the file. */
export async function typeAndWaitStored(page: Page, after: string, text: string): Promise<void> {
  const push = watchStoredPush(page);
  await typeAtEnd(page, after, text);
  await push.done();
}

export { blockTexts, editorLocator, waitEditable };

/** Waits until the stored bytes equal `text`. A save to the host takes up to 30 s. A rename moves the object, so a missing object is not an error here. */
export async function expectStored(item: DriveItem, text: string, timeout = 75_000): Promise<void> {
  await expect.poll(() => storedText(item).catch(() => "<missing>"), { timeout, intervals: [500, 1000, 2000] }).toBe(text);
}

/** Waits until the page shows `saved`: the syncer pushed all edits to the service. */
export async function waitPushed(page: Page): Promise<void> {
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });
}
