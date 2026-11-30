import { expect, type Browser, type BrowserContext, type Page, type WebSocketRoute } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FakeUser, RunningServer } from "../tests/helpers/server";
import * as Y from "yjs";
import type { Profile, ProfileMeta } from "../src/profiles";
import { markdownProfile } from "../src/profiles/markdown";
import { seedDocument } from "../src/app/model";
import { roundTrip } from "../tests/app/support/roundtrip";

export const FEATURES_DIR = join(import.meta.dirname, "..", "tests", "corpus", "features");

export function featureFiles(): string[] {
  return featureFilesIn(FEATURES_DIR, ".md");
}

/** The sorted names of the files with this extension in a corpus folder. */
export function featureFilesIn(dir: string, extension: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith(extension)).sort();
}

export const readFeature = (name: string): Buffer => readFileSync(join(FEATURES_DIR, name));

let counter = 0;
/** A file name that no other test uses, so each test has its own room. */
export function uniqueName(prefix: string, ext = "md"): string {
  counter++;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${counter}.${ext}`;
}

export const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** What the product writes for these Markdown bytes after a no-op conversion. */
export function reserialise(markdown: string): string {
  return reserialiseWith(markdownProfile, markdown);
}

/** What the profile writes for these bytes after a no-op conversion. */
export function reserialiseWith(profile: Profile, text: string): string {
  const parsed = profile.parse(encode(text));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return decode(profile.serialise(parsed.blocks, parsed.meta));
}

/** Timing values that make the tests fast. The app reads them before it starts. */
export const FAST = { pushIntervalMs: 250, pingIntervalMs: 500, pongTimeoutMs: 1000, backoff: { minMs: 100, maxMs: 400, delayedMs: 400 } };

export async function tune(target: Page | BrowserContext, tuning: object = FAST): Promise<void> {
  await target.addInitScript((value) => {
    window.__BLOCKNOTE_WOPI_TUNING = value;
  }, tuning);
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True for an http, https, ws, or wss address on a host other than the local server. */
export function isForeignUrl(address: string): boolean {
  const url = new URL(address);
  return /^(https?|wss?):$/.test(url.protocol) && !LOCAL_HOSTS.has(url.hostname);
}

export interface ForeignWatch {
  /**
   * The foreign requests that the page made, and the ones that the content security policy of the page blocked.
   * The first call makes one control request to a foreign address from a second tab (its console errors stay out of the page under test)
   * and checks that the watch lists it, so an empty list is a real result.
   */
  list(): Promise<string[]>;
}

const CONTROL_HOST = "watch-control.invalid";

/** Records each request to a foreign host. Call it before the page opens. */
export async function watchForeign(page: Page): Promise<ForeignWatch> {
  const requests: string[] = [];
  page.context().on("request", (request) => {
    if (isForeignUrl(request.url())) requests.push(request.url());
  });
  await page.addInitScript(() => {
    const blocked: string[] = [];
    (window as unknown as { __blocked: string[] }).__blocked = blocked;
    document.addEventListener("securitypolicyviolation", (event) => blocked.push(`${event.violatedDirective} ${event.blockedURI}`));
  });
  const read = async () => {
    const blocked = await page.evaluate(() => (window as unknown as { __blocked?: string[] }).__blocked ?? []).catch(() => []);
    return [...requests, ...blocked];
  };
  let controlled = false;
  return {
    list: async () => {
      if (!controlled && !page.isClosed()) {
        controlled = true;
        const tab = await page.context().newPage();
        await tab.evaluate((host) => fetch(`https://${host}/control`).catch(() => undefined), CONTROL_HOST);
        await tab.close();
        await expect.poll(async () => (await read()).some((entry) => entry.includes(CONTROL_HOST)), { message: "the watch must list the control request" }).toBe(true);
      }
      return (await read()).filter((entry) => !entry.includes(CONTROL_HOST));
    },
  };
}

export const editorLocator = (page: Page) => page.locator(".bn-editor");

/** Opens the file in the editor and waits until the document shows. */
export async function openFile(page: Page, server: RunningServer, user: FakeUser, file: string): Promise<void> {
  await page.goto(server.launchUrl(user, file));
  await waitReady(page);
}

/** The states of a page that shows the document. A writer that is not the syncer shows "saving" or "saved". */
const READY_STATES = /^(saved|saving|read-only)$/;

// A page under machine load can connect late. A test that asserts a stuck state uses its own wait.
export const READY_TIMEOUT_MS = 30_000;

export async function waitReady(page: Page): Promise<void> {
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", READY_STATES, { timeout: READY_TIMEOUT_MS });
  await expect(editorLocator(page).or(page.getByTestId("refused"))).toBeVisible({ timeout: READY_TIMEOUT_MS });
}

export async function waitEditable(page: Page): Promise<void> {
  await expect(editorLocator(page)).toHaveAttribute("contenteditable", "true");
}

export async function newPage(browser: Browser, tuneIt = true): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  if (tuneIt) await tune(context);
  const page = await context.newPage();
  return { context, page };
}

/** A page whose tuning has these extra keys, for example `{ parseTimeoutMs: 500 }`. */
export async function newTunedPage(browser: Browser, extra: object): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  await tune(context, { ...FAST, ...extra });
  const page = await context.newPage();
  return { context, page };
}

export const status = (page: Page) => page.evaluate(() => window.__blocknoteWopi!.client.status);

/** The bytes of the file on the fake host, as text. */
export async function hostText(server: RunningServer, name: string): Promise<string> {
  return decode(await server.getFile(name));
}

/** Waits until the file on the host has this text. */
export async function expectHostText(server: RunningServer, name: string, text: string): Promise<void> {
  await expect.poll(() => hostText(server, name), { timeout: 15_000 }).toBe(text);
}

/** The text of the blocks of the editor, one string for each block. */
export async function blockTexts(page: Page): Promise<string[]> {
  return editorLocator(page).evaluate((root) =>
    [...root.querySelectorAll(".bn-block-content")].map((block) => {
      const copy = block.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(".bn-collaboration-cursor__base").forEach((el) => el.remove());
      return (copy.textContent ?? "").replace(/\u2060/g, "").trim();
    }),
  );
}

/** Clicks at the end of the block whose text starts with `text`, and puts the caret at the end of the line. */
export async function caretAtEnd(page: Page, text: string): Promise<void> {
  await editorLocator(page).locator(".bn-block-content", { hasText: text }).first().click({ position: { x: 300, y: 8 } });
  await page.keyboard.press("End");
  await waitSelectionSynced(page);
}

/**
 * Waits until the selection of the editor state equals the selection of the DOM. The browser moves the caret at once on a key
 * press, but ProseMirror reads it in a later `selectionchange` task. A paste event that comes before this task uses the old caret.
 */
export async function waitSelectionSynced(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          // The page has the hook only in fake host mode. The Drive tests type with real keys, which ProseMirror takes in order.
          const view = window.__blocknoteWopi?.editor?.prosemirrorView;
          if (!view) return true;
          const dom = window.getSelection();
          if (!dom?.anchorNode || !dom.focusNode) return false;
          const { anchor, head } = view.state.selection;
          return view.posAtDOM(dom.anchorNode, dom.anchorOffset) === anchor && view.posAtDOM(dom.focusNode, dom.focusOffset) === head;
        }),
      { message: "the editor state has not taken the selection of the DOM" },
    )
    .toBe(true);
}

/** Waits until the save indicator shows "saved" and the relay holds all updates. */
export async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId("connection")).toHaveAttribute("data-state", "saved");
}

/**
 * Waits until the server holds the edits, then closes the page. The last client that leaves makes the
 * server write the file to the host at once. Without this the host copy lags by up to a minute.
 */
export async function saveAndLeave(page: Page): Promise<void> {
  await waitServerHolds(page);
  await page.close();
}

/** Waits until the page made an edit and the relay and the file push hold all of its edits. */
export async function waitServerHolds(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = window.__blocknoteWopi!.client.status;
        return s.localUpdates > 0 && s.unacked === 0 && !s.unsaved;
      }),
    )
    .toBe(true);
}

export interface SocketControl {
  /** Drops the frames in both directions and refuses new sockets, like a network that went away without a close. */
  goOffline(): void;
  goOnline(): void;
}

/**
 * Puts the WebSocket of the page behind a switch. Chromium and Firefox keep an open WebSocket when the
 * context goes offline, so the tests use this switch for both browsers. Call it before the page opens.
 */
export async function controlSockets(page: Page): Promise<SocketControl> {
  let online = true;
  const open = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/ws\?/, (ws) => {
    if (!online) {
      void ws.close({ code: 1006, reason: "offline" });
      return;
    }
    const server = ws.connectToServer();
    open.add(ws);
    ws.onMessage((m) => {
      if (online) server.send(m);
    });
    server.onMessage((m) => {
      if (online) ws.send(m);
    });
    ws.onClose(() => open.delete(ws));
  });
  return {
    goOffline: () => {
      online = false;
    },
    goOnline: () => {
      online = true;
    },
  };
}

/** Opens the file with an access token that the fake host ends after `ttlMs`, rounded up to whole seconds. */
export async function openWithTokenLifetime(page: Page, server: RunningServer, user: FakeUser, file: string, ttlMs: number): Promise<void> {
  await page.goto(`${server.launchUrl(user, file)}&ttl=${Math.ceil(ttlMs / 1000)}`);
  await waitReady(page);
}

/** The blocks that the live editor holds now. Needs `testHooks`. */
export async function editorBlocks(page: Page): Promise<unknown[]> {
  return page.evaluate(() => JSON.parse(JSON.stringify(window.__blocknoteWopi!.editor!.document)) as unknown[]);
}

/** The blocks of the editor after the file round trip (serialise, then parse) must equal the blocks before it. */
export function expectSurvivesCodec(blocks: unknown[]): void {
  expectSurvivesCodecWith(markdownProfile, blocks);
}

/** The same check for any profile. `meta` is the file facts, for example the line end of a txt file. */
export function expectSurvivesCodecWith(profile: Profile, blocks: unknown[], meta: ProfileMeta = {}): void {
  const doc = new Y.Doc();
  seedDocument(profile, doc, { ok: true, blocks: blocks as never, meta });
  const { before, after } = roundTrip(profile, doc);
  expect(after).toEqual(before);
}

/**
 * Dispatches a paste event with these clipboard types on the editor, and returns the time that the synchronous part of the
 * handler took, in ms. A key `Files` adds a PNG file.
 */
export async function pasteTimed(page: Page, items: Record<string, string>, withFile = false): Promise<number> {
  return page.evaluate(
    ([data, file]) => {
      const transfer = new DataTransfer();
      for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
      if (file) transfer.items.add(new File([new Uint8Array([137, 80, 78, 71])], "x.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
      // Firefox gives a synthetic event an empty copy of the data, so the event gets the real one.
      Object.defineProperty(event, "clipboardData", { value: transfer });
      const start = performance.now();
      document.querySelector(".bn-editor")!.dispatchEvent(event);
      return performance.now() - start;
    },
    [items, withFile] as const,
  );
}

/** Dispatches a paste event with these clipboard types on the editor. A key `Files` adds a PNG file. */
export async function pasteItems(page: Page, items: Record<string, string>, withFile = false): Promise<void> {
  await pasteTimed(page, items, withFile);
}

/** The time of the reference workload of `machineFactor` on a developer machine with no load, in ms. The engines differ. */
const REFERENCE_MS: Record<string, number> = { chromium: 45, firefox: 110 };
/** A machine that needs more than this many times the reference time gets no more room: a real regression must still fail. */
export const MAX_MACHINE_FACTOR = 4;

/**
 * How many times slower than a developer machine this machine is right now, from 1 to `MAX_MACHINE_FACTOR`. The page runs a fixed
 * workload (script and layout, as the editor does). Call it after the test starts its load, if it has one. Time limits that depend on
 * the speed of the machine are multiplied by the factor.
 */
export async function machineFactor(page: Page): Promise<number> {
  const median = await page.evaluate(() => {
    const times: number[] = [];
    // The first run warms up the engine.
    for (let run = 0; run < 8; run++) {
      const began = performance.now();
      const host = document.createElement("div");
      document.body.append(host);
      for (let i = 0; i < 4_000; i++) {
        const el = document.createElement("span");
        el.textContent = `n${i}`;
        host.append(el);
      }
      let sum = 0;
      for (let i = 0; i < 4_000_000; i++) sum += Math.sqrt(i) % 7;
      sum += host.offsetHeight;
      host.remove();
      if (sum < 0) throw new Error("unreachable");
      if (run > 0) times.push(performance.now() - began);
    }
    return times.sort((a, b) => a - b)[3]!;
  });
  const engine = page.context().browser()?.browserType().name() ?? "chromium";
  const factor = Math.min(MAX_MACHINE_FACTOR, Math.max(1, median / (REFERENCE_MS[engine] ?? 45)));
  console.log(`MACHINE ${engine}: reference workload ${Math.round(median)} ms, factor ${factor.toFixed(2)}`);
  return factor;
}
