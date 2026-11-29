// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ParseError, ParseResult } from "../profiles";
import { markdownProfile } from "../profiles/markdown";
import { txtProfile } from "../profiles/txt";
import { saveRefusalKey } from "./saveRefusal";
import { RelayClient } from "../relay";
import { FakeSocket, last, welcome } from "../relay/testkit";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { seedDocument } from "./model";
import { createSession, quietTimeMs, SaveCancelled, SaveRefused, type Config, type ParseFile, type Session } from "./session";

installDomPolyfills();

const base: Config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws", testHooks: true };
const TOO_MANY: ParseError = { code: "too-complex", message: "A paragraph, a heading, or a table cell has more than 4000 inline elements." };
const OK: ParseResult = { ok: true, blocks: [], meta: {} };
const decode = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes!);

type Serialise = () => Uint8Array | null | Promise<Uint8Array | null>;
const serialiseOf = (s: Session) => (s.client as unknown as { opts: { serialise: Serialise } }).opts.serialise;

const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: "text", text: value, styles });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content, children: [] });
const boldRuns = (count: number) => Array.from({ length: count }, () => [text("a", { bold: true }), text(" ")]).flat();
const wwwLine = (count: number) => text(Array.from({ length: count }, (_, i) => `www.a${i}.com`).join(" "));

/** Replaces the blocks of the shared document. The edit goes through Yjs as an edit of the user does. */
function setBlocksOf(profile: typeof markdownProfile | typeof txtProfile, s: Session, blocks: unknown[]): void {
  const doc = s.client.doc;
  const fragment = doc.getXmlFragment("blocknote");
  doc.transact(() => fragment.delete(0, fragment.length));
  seedDocument(profile, doc, { ok: true, blocks: blocks as never, meta: {} });
}
const setBlocks = (s: Session, ...blocks: unknown[]): void => setBlocksOf(markdownProfile, s, blocks);

async function check(s: Session): Promise<void> {
  try {
    await serialiseOf(s)();
  } catch {
    // A refusal sets the verdict, and the verdict is what the test needs.
  }
}

/** Makes the relay client report what it reports for a syncer. */
function report(s: Session, patch: { unsaved?: boolean; syncer?: boolean; state?: "synced" | "connecting" }) {
  vi.spyOn(s.client, "status", "get").mockReturnValue({ ...s.client.status, unsaved: true, syncer: true, ...patch });
}

function cleanUp(session: Session | null) {
  vi.restoreAllMocks();
  vi.useRealTimers();
  session?.destroy();
  delete window.__blocknoteWopi;
  Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
  FakeSocket.instances.length = 0;
}

describe("the quiet time of the early check", () => {
  it.each([
    [null, 300],
    [0, 300],
    [2, 300],
    [30, 300],
    [31, 310],
    [50, 500],
    [120, 1200],
    [200, 2000],
    [5000, 2000],
  ])("is %s ms of serialise time -> %s ms", (measured, expected) => {
    expect(quietTimeMs(measured)).toBe(expected);
  });
});

describe("the push at page close", () => {
  let session: Session | null = null;
  afterEach(() => {
    cleanUp(session);
    session = null;
  });

  let exit: { threw: unknown; value: ReturnType<Serialise> | undefined } = { threw: undefined, value: undefined };

  function open(verdict: () => ParseResult = () => OK, tuning: object = {}, profile: typeof markdownProfile | typeof txtProfile = markdownProfile) {
    vi.spyOn(RelayClient.prototype, "pushNow").mockImplementation(function (this: RelayClient) {
      try {
        exit.value = (this as unknown as { opts: { serialise: Serialise } }).opts.serialise();
      } catch (error) {
        exit.threw = error;
      }
      return Promise.resolve("stored");
    });
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 40, ...tuning } as never;
    const parse = vi.fn<ParseFile>(async () => verdict());
    const made = createSession(base, profile, parse);
    session = made;
    report(made, { state: "connecting" });
    return { session: made, parse };
  }

  function unload(s: Session) {
    exit = { threw: undefined, value: undefined };
    void s.client.pushNow("unload");
    return exit;
  }

  // Each case sets up a history of documents and verdicts, then the page closes with the document that the case ends with.
  const cases: { name: string; refuseFirst?: boolean; verdicts: ("ok" | "refused" | "none")[]; docs: unknown[][]; pushes: boolean }[] = [
    { name: "no verdict, the estimate passes", verdicts: ["none"], docs: [[paragraph(text("first"))]], pushes: true },
    { name: "no verdict, the estimate fails on inline parts", verdicts: ["none"], docs: [[paragraph(...boldRuns(4100))]], pushes: false },
    { name: "no verdict, the estimate fails on text that becomes links", verdicts: ["none"], docs: [[paragraph(wwwLine(4100))]], pushes: false },
    { name: "no verdict, the estimate fails on addresses in capital letters", verdicts: ["none"], docs: [[paragraph(text(wwwLine(4100).text.toUpperCase()))]], pushes: false },
    { name: "no verdict, 4100 lines of code are not inline parts", verdicts: ["none"], docs: [[{ type: "codeBlock", props: { language: "", meta: "" }, content: [text("x\n".repeat(4100))], children: [] }]], pushes: true },
    { name: "the verdict of this version is ok, also when the estimate fails", verdicts: ["ok"], docs: [[paragraph(...boldRuns(4100))]], pushes: true },
    { name: "the verdict of this version is a refusal", verdicts: ["refused"], docs: [[paragraph(text("first"))]], pushes: false },
    { name: "an older refusal, a new version that the estimate passes", verdicts: ["refused", "none"], docs: [[paragraph(text("first"))], [paragraph(text("ok"))]], pushes: false },
    { name: "an older ok, a new version that the estimate passes", verdicts: ["ok", "none"], docs: [[paragraph(text("first"))], [paragraph(text("ok"))]], pushes: true },
    { name: "an older ok, a new version that the estimate fails", verdicts: ["ok", "none"], docs: [[paragraph(text("first"))], [paragraph(...boldRuns(4100))]], pushes: false },
    { name: "an older refusal, then an ok for the next version, then a new version", verdicts: ["refused", "ok", "none"], docs: [[paragraph(text("a"))], [paragraph(text("b"))], [paragraph(text("c"))]], pushes: true },
  ];

  for (const c of cases) {
    it(`${c.pushes ? "pushes" : "does not push"}: ${c.name}`, async () => {
      let next: "ok" | "refused" | "none" = "ok";
      const { session, parse } = open(() => (next === "refused" ? { ok: false, error: TOO_MANY } : OK));
      for (const [i, blocks] of c.docs.entries()) {
        setBlocks(session, ...blocks);
        next = c.verdicts[i]!;
        if (next === "none") continue;
        await check(session);
      }
      const checked = parse.mock.calls.length;
      const out = unload(session);
      expect(parse).toHaveBeenCalledTimes(checked);
      if (c.pushes) {
        expect(out.threw).toBeUndefined();
        expect(ArrayBuffer.isView(out.value)).toBe(true);
      } else {
        expect(out.threw).toBeInstanceOf(SaveRefused);
      }
    });
  }

  it("applies the byte limit first, also with an older ok verdict", async () => {
    const { session } = open(() => OK, { maxBytes: 200 });
    setBlocks(session, paragraph(text("small")));
    await serialiseOf(session)();
    setBlocks(session, paragraph(text("x".repeat(300))));
    expect(unload(session).threw).toBeInstanceOf(SaveRefused);
  });

  it("names lines in the refusal of the estimate for a plain text profile, and blocks for Markdown", () => {
    const refusalAt = (profile: typeof markdownProfile | typeof txtProfile, count: number) => {
      const { session } = open(() => OK, {}, profile);
      setBlocksOf(profile, session, Array.from({ length: count }, () => paragraph(text("x"))));
      return (unload(session).threw as SaveRefused).refusal;
    };
    const txt = refusalAt(txtProfile, txtProfile.limits.maxBlocks + 1);
    expect(saveRefusalKey(txt)).toBe("saveRefusedLines");
    cleanUp(session);
    expect(saveRefusalKey(refusalAt(markdownProfile, markdownProfile.limits.maxBlocks + 1))).toBe("saveRefusedUnknown");
  });

  it("keeps the reason of the refusal for the log of the relay client", async () => {
    const { session } = open(() => ({ ok: false, error: TOO_MANY }));
    setBlocks(session, paragraph(text("first")));
    await check(session);
    expect((unload(session).threw as SaveRefused).refusal).toEqual(TOO_MANY);
  });

  it("forgets the verdicts when the client replaces the document", async () => {
    const { session } = open(() => ({ ok: false, error: TOO_MANY }));
    setBlocks(session, paragraph(text("first")));
    await check(session);
    (session.client as unknown as { emit(type: "doc", value: unknown): void }).emit("doc", { doc: new Y.Doc(), previous: session.client.doc, discardedChanges: false });
    expect(unload(session).threw).toBeUndefined();
  });
});

describe("a page that is hidden", () => {
  let session: Session | null = null;
  afterEach(() => {
    cleanUp(session);
    session = null;
  });

  it("does not set the flag of page close: the push goes through the check", async () => {
    let seen: boolean | undefined;
    vi.spyOn(RelayClient.prototype, "pushNow").mockImplementation(function (this: RelayClient) {
      const result = (this as unknown as { opts: { serialise: Serialise } }).opts.serialise();
      seen = result instanceof Promise;
      return Promise.resolve("stored");
    });
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    const parse = vi.fn<ParseFile>(async () => OK);
    session = createSession(base, markdownProfile, parse);
    setBlocks(session, paragraph(text("first")));
    report(session, { state: "connecting" });
    void session.client.pushNow("hidden");
    expect(seen).toBe(true);
    await Promise.resolve();
    expect(parse).toHaveBeenCalledOnce();
  });
});

describe("a session with a relay client that is a syncer", () => {
  let session: Session | null = null;
  afterEach(() => {
    cleanUp(session);
    session = null;
  });

  const puts: string[] = [];

  function start(parse: ParseFile, tuning: object = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    puts.length = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/conflict")) return new Response('{"inConflict":false,"saveStalled":false}');
      puts.push(decode(init!.body as Uint8Array));
      return new Response(null, { status: 204 });
    });
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, fetch: fetchMock, pushIntervalMs: 5000, pingIntervalMs: 1e9, ...tuning } as never;
    const made = createSession(base, markdownProfile, parse);
    session = made;
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2 }));
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });
    return { session: made, ws, fetchMock };
  }

  const settle = () => vi.advanceTimersByTimeAsync(0);
  // A manual push waits until the relay holds each update.
  async function acknowledge(ws: ReturnType<typeof last>): Promise<void> {
    await vi.advanceTimersByTimeAsync(10);
    const seq = ws.frames("update").length;
    ws.serve({ type: "ack", seq, next: seq + 1 });
  }
  const gateOf = (s: Session) => window.__blocknoteWopi!.gate!() ?? (s ? null : null);

  it("pushes a hidden page with an ok verdict, after the parse", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(text("edit")));
    await session.client.pushNow("hidden");
    expect(parse).toHaveBeenCalledOnce();
    expect(puts).toEqual(["edit\n"]);
  });

  it("does not push a hidden page when the parse refuses the file", async () => {
    const parse = vi.fn<ParseFile>(async () => ({ ok: false, error: TOO_MANY }));
    const { session } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(...boldRuns(4100)));
    expect(await session.client.pushNow("hidden")).toBe("error");
    expect(parse).toHaveBeenCalledOnce();
    expect(puts).toEqual([]);
    expect(session.getSnapshot().saveRefused).toEqual(TOO_MANY);
  });

  it("verifies early after the quiet time, with no push, and the push that follows uses the same verdict", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session, ws } = start(parse);
    await settle();
    puts.length = 0;
    const serialise = vi.spyOn(markdownProfile, "serialise");
    setBlocks(session, paragraph(text("edit")));
    await vi.advanceTimersByTimeAsync(299);
    expect(parse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(parse).toHaveBeenCalledOnce();
    expect(gateOf(session).verdictVersion).toBe(gateOf(session).docVersion);
    expect(puts).toEqual([]);
    await acknowledge(ws);
    expect(await session.client.pushNow("manual")).toBe("stored");
    expect(puts).toEqual(["edit\n"]);
    expect(parse).toHaveBeenCalledOnce();
    expect(serialise).toHaveBeenCalledOnce();
  });

  it("restarts the quiet time at each edit", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session } = start(parse);
    await settle();
    setBlocks(session, paragraph(text("a")));
    await vi.advanceTimersByTimeAsync(200);
    setBlocks(session, paragraph(text("b")));
    await vi.advanceTimersByTimeAsync(299);
    expect(parse).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(parse).toHaveBeenCalledOnce();
  });

  it("shows the notice of a refusal from the early check, and does not push", async () => {
    const parse = vi.fn<ParseFile>(async () => ({ ok: false, error: TOO_MANY }));
    const { session } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(...boldRuns(4100)));
    await vi.advanceTimersByTimeAsync(300);
    expect(session.getSnapshot().saveRefused).toBeNull();
    await vi.advanceTimersByTimeAsync(150);
    expect(session.getSnapshot().saveRefused).toEqual(TOO_MANY);
    expect(puts).toEqual([]);
  });

  it("starts no early check when nothing is unsaved, or when the page is not the syncer", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session } = start(parse);
    await settle();
    report(session, { unsaved: false, state: "synced" });
    setBlocks(session, paragraph(text("a")));
    await vi.advanceTimersByTimeAsync(5000);
    report(session, { syncer: false, state: "synced" });
    setBlocks(session, paragraph(text("b")));
    await vi.advanceTimersByTimeAsync(5000);
    expect(parse).not.toHaveBeenCalled();
  });

  it("waits more for a document that is slow to serialise", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session } = start(parse);
    await settle();
    let clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 100));
    setBlocks(session, paragraph(text("a")));
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledOnce();
    // The first check measured 100 ms of serialise time, so the next quiet time is 1000 ms.
    setBlocks(session, paragraph(text("b")));
    await vi.advanceTimersByTimeAsync(999);
    expect(parse).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("does not start a second parse while one runs, and checks the new version after it", async () => {
    let release: () => void = () => undefined;
    const parse = vi.fn<ParseFile>(() => new Promise((resolve) => (release = () => resolve(OK))));
    const { session } = start(parse);
    await settle();
    setBlocks(session, paragraph(text("a")));
    await vi.advanceTimersByTimeAsync(300);
    setBlocks(session, paragraph(text("b")));
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledTimes(2);
    release();
    await settle();
    expect(gateOf(session).verdictVersion).toBe(gateOf(session).docVersion);
  });

  it("warns one time when it pushes after a parse that ended with too-slow", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const parse = vi.fn<ParseFile>(async () => ({ ok: false, error: { code: "too-slow", message: "slow" } }));
    const { session, ws } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(text("edit")));
    await acknowledge(ws);
    await session.client.pushNow("manual");
    await session.client.pushNow("manual");
    expect(puts[0]).toBe("edit\n");
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain("too-slow");
  });

  it("retries the push, with no notice and no error, when the document changes during the parse", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let release: () => void = () => undefined;
    let first = true;
    const parse = vi.fn<ParseFile>(() => (first ? new Promise((resolve) => (release = () => resolve(OK))) : Promise.resolve(OK)));
    const { session, ws } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(text("edit")));
    await acknowledge(ws);
    const original = session.client.doc;
    const push = session.client.pushNow("manual");
    await settle();
    const swap = vi.spyOn(session.client, "doc", "get").mockReturnValue(new Y.Doc());
    first = false;
    release();
    expect(await push).toBe("error");
    expect(puts).toEqual([]);
    expect(session.getSnapshot().saveRefused).toBeNull();
    expect(gateOf(session).verdictVersion).toBeNull();
    expect(errors).not.toHaveBeenCalled();
    swap.mockReturnValue(original);
    await vi.advanceTimersByTimeAsync(6000);
    expect(puts).toEqual(["edit\n"]);
  });

  it("throws SaveCancelled from the serialiser, and sets no verdict, when the document changes during the parse", async () => {
    let release: () => void = () => undefined;
    const parse = vi.fn<ParseFile>(() => new Promise((resolve) => (release = () => resolve({ ok: false, error: TOO_MANY }))));
    const { session } = start(parse);
    await settle();
    setBlocks(session, paragraph(text("edit")));
    const pending = serialiseOf(session)() as Promise<Uint8Array>;
    const outcome = pending.then(
      () => "pushed",
      (error: unknown) => error,
    );
    vi.spyOn(session.client, "doc", "get").mockReturnValue(new Y.Doc());
    release();
    expect(await outcome).toBeInstanceOf(SaveCancelled);
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("does not show the old refusal when a newer push already stored the file", async () => {
    const releases: ((r: ParseResult) => void)[] = [];
    const parse = vi.fn<ParseFile>(() => new Promise((resolve) => releases.push(resolve)));
    const { session, ws } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(...boldRuns(4100)));
    await vi.advanceTimersByTimeAsync(300);
    expect(parse).toHaveBeenCalledOnce();
    setBlocks(session, paragraph(text("good")));
    await acknowledge(ws);
    const push = session.client.pushNow("manual");
    await settle();
    expect(parse).toHaveBeenCalledTimes(2);
    releases[1]!(OK);
    expect(await push).toBe("stored");
    const reasons: string[] = [];
    session.client.on("push", (e) => reasons.push(e.reason));
    releases[0]!({ ok: false, error: TOO_MANY });
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot().saveRefused).toBeNull();
    await vi.advanceTimersByTimeAsync(6000);
    expect(session.getSnapshot().saveRefused).toBeNull();
    expect(reasons).not.toContain("shrunk");
  });

  it("keeps the notice of a newer refusal when an older parse ends with ok", async () => {
    const releases: ((r: ParseResult) => void)[] = [];
    const parse = vi.fn<ParseFile>(() => new Promise((resolve) => releases.push(resolve)));
    const { session, ws } = start(parse);
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(text("first")));
    await vi.advanceTimersByTimeAsync(300);
    setBlocks(session, paragraph(...boldRuns(4100)));
    await acknowledge(ws);
    const push = session.client.pushNow("manual");
    await settle();
    expect(parse).toHaveBeenCalledTimes(2);
    releases[1]!({ ok: false, error: TOO_MANY });
    expect(await push).toBe("error");
    releases[0]!(OK);
    await vi.advanceTimersByTimeAsync(200);
    expect(session.getSnapshot().saveRefused).toEqual(TOO_MANY);
    expect(puts).toEqual([]);
  });

  it("pushes the repaired file after the quiet time, also when the early check finds the ok verdict", async () => {
    let bad = true;
    const parse = vi.fn<ParseFile>(async () => (bad ? { ok: false, error: TOO_MANY } : OK));
    const { session, ws } = start(parse, { pushIntervalMs: 2000, earlyQuietMs: 300 });
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(...boldRuns(4100)));
    await acknowledge(ws);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(session.getSnapshot().saveRefused).toEqual(TOO_MANY);
    expect(puts).toEqual([]);
    bad = false;
    setBlocks(session, paragraph(text("good")));
    await acknowledge(ws);
    await vi.advanceTimersByTimeAsync(2500);
    expect(puts).toEqual(["good\n"]);
    expect(session.getSnapshot().saveRefused).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(puts).toEqual(["good\n"]);
  });

  it("does not push by itself when the early check finds an ok verdict and no refusal came before", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session, ws } = start(parse, { pushIntervalMs: 60_000, earlyQuietMs: 300 });
    await settle();
    puts.length = 0;
    setBlocks(session, paragraph(text("edit")));
    await acknowledge(ws);
    await vi.advanceTimersByTimeAsync(5000);
    expect(parse).toHaveBeenCalledOnce();
    expect(puts).toEqual([]);
  });

  it("clears the early timer when the session is destroyed during the quiet time", async () => {
    const parse = vi.fn<ParseFile>(async () => OK);
    const { session } = start(parse);
    await settle();
    setBlocks(session, paragraph(text("edit")));
    session.destroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(parse).not.toHaveBeenCalled();
  });

  it("forgets the newest verdict when the page loses the syncer role", async () => {
    const parse = vi.fn<ParseFile>(async () => ({ ok: false, error: TOO_MANY }));
    const { session, ws } = start(parse);
    await settle();
    setBlocks(session, paragraph(...boldRuns(4100)));
    await vi.advanceTimersByTimeAsync(300);
    expect(gateOf(session).verdictVersion).not.toBeNull();
    ws.serve({ type: "role", syncer: false });
    await settle();
    expect(session.client.status.syncer).toBe(false);
    expect(gateOf(session).verdictVersion).toBeNull();
    ws.serve({ type: "role", syncer: true });
    await settle();
    expect(gateOf(session).verdictVersion).toBeNull();
  });
});
