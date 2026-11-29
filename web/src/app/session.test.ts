// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ParseError, ParseResult } from "../profiles";
import { markdownProfile } from "../profiles/markdown";
import { RelayClient } from "../relay";
import { FakeSocket, last, welcome } from "../relay/testkit";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { refusalOf, seedDocument } from "./model";
import { parseInWorker } from "./parse/parse-in-worker";
import { createSession, fetchFileBytes, fileRefusalCode, seedWithinLimit, SaveRefused, type Config, type ParseFile, type Session } from "./session";
import { SeedLoadError } from "../relay";
import { docsProfile } from "../profiles/docs";

installDomPolyfills();

const base: Config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" };
const direct: ParseFile = (profile, bytes, options) => parseInWorker(profile.id, bytes, { ...options, mode: "direct" });
const encode = (text: string) => new TextEncoder().encode(text);

function documentOf(bytes: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, markdownProfile.parse(bytes));
  return doc;
}

type Emitter = { emit(type: "doc", value: { doc: Y.Doc; previous: Y.Doc; discardedChanges: boolean }): void };

describe("test hooks", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
  });

  function watchTuning(value: object) {
    const reads = vi.fn();
    Object.defineProperty(window, "__BLOCKNOTE_WOPI_TUNING", {
      configurable: true,
      get() {
        reads();
        return value;
      },
    });
    return reads;
  }

  it("does not read the tuning object and does not expose the client without testHooks", () => {
    const reads = watchTuning({ WebSocket: FakeSocket });
    session = createSession(base, markdownProfile);
    expect(reads).not.toHaveBeenCalled();
    expect(window.__blocknoteWopi).toBeUndefined();
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("does not read the tuning object when testHooks is false", () => {
    const reads = watchTuning({ WebSocket: FakeSocket });
    session = createSession({ ...base, testHooks: false }, markdownProfile);
    expect(reads).not.toHaveBeenCalled();
    expect(window.__blocknoteWopi).toBeUndefined();
  });

  it("reads the tuning object and exposes the client with testHooks", () => {
    const reads = watchTuning({ WebSocket: FakeSocket });
    session = createSession({ ...base, testHooks: true }, markdownProfile);
    expect(reads).toHaveBeenCalled();
    expect(window.__blocknoteWopi?.client).toBe(session.client);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("removes the exposed client at destroy", () => {
    watchTuning({ WebSocket: FakeSocket });
    session = createSession({ ...base, testHooks: true }, markdownProfile);
    session.destroy();
    expect(window.__blocknoteWopi).toBeUndefined();
  });
});

describe("a document that the client discards", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
  });

  function start(): { session: Session; emit: Emitter["emit"] } {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile);
    const emitter = session.client as unknown as Emitter;
    return { session, emit: (type, value) => emitter.emit(type, value) };
  }

  it("keeps the unsaved text, serialised with the profile, and destroys the old document", () => {
    const { session, emit } = start();
    const previous = documentOf(encode("# Title\n\nunsaved words\n"));
    const destroy = vi.spyOn(previous, "destroy");
    emit("doc", { doc: new Y.Doc(), previous, discardedChanges: true });
    expect(session.getSnapshot().discarded).toEqual([{ id: 1, text: "# Title\n\nunsaved words\n" }]);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("keeps the version until the user closes it", () => {
    const { session, emit } = start();
    emit("doc", { doc: new Y.Doc(), previous: documentOf(encode("one\n")), discardedChanges: true });
    emit("doc", { doc: new Y.Doc(), previous: documentOf(encode("two\n")), discardedChanges: true });
    const versions = session.getSnapshot().discarded;
    expect(versions.map((v) => v.text)).toEqual(["one\n", "two\n"]);
    session.dismissDiscarded(versions[0]!.id);
    expect(session.getSnapshot().discarded.map((v) => v.text)).toEqual(["two\n"]);
  });

  it("does not put the text back into the new document", () => {
    const { session, emit } = start();
    const next = new Y.Doc();
    emit("doc", { doc: next, previous: documentOf(encode("unsaved\n")), discardedChanges: true });
    expect(session.getSnapshot().doc.getXmlFragment("blocknote").length).toBe(0);
  });

  it("makes no notice and leaves the old document to the client when no change was lost", () => {
    const { session, emit } = start();
    const previous = documentOf(encode("saved\n"));
    const destroy = vi.spyOn(previous, "destroy");
    emit("doc", { doc: new Y.Doc(), previous, discardedChanges: false });
    expect(session.getSnapshot().discarded).toEqual([]);
    expect(destroy).not.toHaveBeenCalled();
  });

  it("keeps a notice with no text when the old document cannot be serialised", () => {
    const { session, emit } = start();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const previous = documentOf(encode("x\n"));
    vi.spyOn(markdownProfile, "serialise").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    emit("doc", { doc: new Y.Doc(), previous, discardedChanges: true });
    expect(session.getSnapshot().discarded).toEqual([{ id: 1, text: null }]);
    errors.mockRestore();
    vi.restoreAllMocks();
  });

  it("gives the text of the current document", () => {
    const { session } = start();
    seedDocument(markdownProfile, session.client.doc, markdownProfile.parse(encode("now\n")));
    expect(session.currentText()).toBe("now\n");
  });
});

describe("a refusal of the page and a refusal of the file", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  async function seed(parse: ParseFile, text = "# T\n\nfile text\n", tuning: object = {}) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(text)));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, ...tuning } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile, parse);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.waitFor(() => expect(session!.getSnapshot().localRefusal !== null || ws.frames("seeded").length > 0 || ws.closedWith !== null).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return ws;
  }

  it.each(["too-slow", "internal"] as const)("%s: the page gives up the seed, leaves the room, and writes no refusal into the document", async (code) => {
    const ws = await seed(async () => ({ ok: false, error: { code, message: "x" } }));
    const snap = session!.getSnapshot();
    expect(snap.localRefusal).toEqual({ code, text: "# T\n\nfile text\n" });
    expect(snap.refusal).toBeNull();
    expect(snap.seedFailed).toBe(false);
    expect(ws.frames("seeded")).toHaveLength(0);
    expect(ws.frames("update")).toHaveLength(0);
    expect(ws.closedWith).toBe(1000);
    expect(session!.client.status.state).toBe("closed");
  });

  it("does not join again after the refusal of the page", async () => {
    await seed(async () => ({ ok: false, error: { code: "too-slow", message: "x" } }));
    const sockets = FakeSocket.instances.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(FakeSocket.instances).toHaveLength(sockets);
  });

  it("keeps a refusal of the file in the shared document", async () => {
    const ws = await seed(async () => ({ ok: false, error: { code: "too-complex", message: "x" } }));
    const snap = session!.getSnapshot();
    expect(snap.localRefusal).toBeNull();
    expect(snap.refusal).toBe("too-complex");
    expect(ws.frames("seeded")).toHaveLength(1);
  });

  describe("a seed above the frame limit", () => {
    const text = `${Array.from({ length: 200 }, (_, i) => `# heading ${i}`).join("\n\n")}\n`;

    it("is a refusal of the file in the room, with one SEEDED frame and no close", async () => {
      const ws = await seed(direct, text, { maxUpdateBytes: 2000 });
      const snap = session!.getSnapshot();
      expect(snap.refusal).toBe("too-complex");
      expect(snap.localRefusal).toBeNull();
      expect(snap.seedFailed).toBe(false);
      expect(ws.closedWith).toBeNull();
      expect(ws.frames("seeded")).toHaveLength(1);
      const frames = ws.frames("update");
      expect(frames).toHaveLength(1);
      expect(frames[0]!.update.length).toBeLessThanOrEqual(2000);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it("writes the refusal into a document, and only a small state", () => {
      const doc = new Y.Doc();
      seedWithinLimit(markdownProfile, doc, markdownProfile.parse(encode(text)), 2000);
      expect(refusalOf(doc)).toBe("too-complex");
      expect(Y.encodeStateAsUpdate(doc).length).toBeLessThan(200);
    });

    it("seeds the document when the state fits the limit", async () => {
      const ws = await seed(direct, text, { maxUpdateBytes: 1 << 20 });
      expect(session!.getSnapshot().refusal).toBeNull();
      expect(ws.frames("seeded")).toHaveLength(1);
      expect(ws.frames("update")[0]!.update.length).toBeGreaterThan(2000);
    });
  });

  describe("a seed that throws", () => {
    const grid = { type: "table", content: { type: "tableContent", rows: [{ cells: [{ type: "tableCell", content: [], props: { rowspan: 2 } }] }, { cells: [] }] } };
    const throwing: ParseResult = { ok: true, blocks: [grid] as never, meta: {} };

    it("writes the refusal invalid into a document, and a small state", async () => {
      await docsProfile.load?.();
      expect(() => seedDocument(docsProfile, new Y.Doc(), throwing)).toThrow();
      const doc = new Y.Doc();
      seedWithinLimit(docsProfile, doc, throwing, 1 << 20);
      expect(refusalOf(doc)).toBe("invalid");
      expect(Y.encodeStateAsUpdate(doc).length).toBeLessThan(300);
    });

    it("is a refusal of the file in the room, with one SEEDED frame, no close, and no second join", async () => {
      await docsProfile.load?.();
      vi.stubGlobal("fetch", vi.fn(async () => new Response("x")));
      window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
      session = createSession({ ...base, fileName: "a.docs", editor: "docs", testHooks: true }, docsProfile, async () => throwing);
      const ws = last();
      ws.open();
      ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
      ws.serve({ type: "seed-request", gen: 1, mode: 0 });
      await vi.waitFor(() => expect(ws.frames("seeded")).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const snap = session.getSnapshot();
      expect(snap.refusal).toBe("invalid");
      expect(snap.localRefusal).toBeNull();
      expect(snap.seedFailed).toBe(false);
      expect(ws.closedWith).toBeNull();
      expect(ws.frames("seeded")).toHaveLength(1);
      expect(FakeSocket.instances).toHaveLength(1);
    });
  });

  it("does not make a refusal of the page when the seed was cancelled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x")));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    let release: () => void = () => undefined;
    const parse: ParseFile = (_p, _b, { signal }) =>
      new Promise((resolve) => {
        release = () => resolve({ ok: false, error: { code: "internal", message: signal.aborted ? "The parse was cancelled." : "x" } });
      });
    session = createSession({ ...base, testHooks: true }, markdownProfile, parse);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    ws.serve({ type: "seed-request", gen: 2, mode: 0 });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.getSnapshot().localRefusal).toBeNull();
  });
});

describe("a save above the size limit", () => {
  let session: Session | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
  });

  const serialiseOf = (s: Session) => (s.client as unknown as { opts: { serialise: () => Uint8Array | null | Promise<Uint8Array | null> } }).opts.serialise;

  it("throws before the push, sets the flag, and gives the bytes again when the file fits", async () => {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, maxBytes: 100 } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile);
    const doc = session.client.doc;
    seedDocument(markdownProfile, doc, markdownProfile.parse(encode(`${"word ".repeat(60)}\n`)));
    const serialise = serialiseOf(session);
    vi.spyOn(session.client, "status", "get").mockReturnValue({ ...session.client.status, unsaved: true, syncer: true });
    expect(() => serialise()).toThrow(/limit is 100 bytes/);
    await vi.waitFor(() => expect(session!.getSnapshot().saveRefused?.code).toBe("too-large"));
    const fragment = doc.getXmlFragment("blocknote");
    doc.transact(() => fragment.delete(0, fragment.length));
    seedDocument(markdownProfile, doc, markdownProfile.parse(encode("short\n")));
    expect(new TextDecoder().decode((await serialise())!)).toBe("short\n");
    await vi.waitFor(() => expect(session!.getSnapshot().saveRefused).toBeNull());
  });

  it("uses the limit of the profile when the tuning has none", () => {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile);
    seedDocument(markdownProfile, session.client.doc, markdownProfile.parse(encode(`${"word ".repeat(60)}\n`)));
    expect(serialiseOf(session)()).not.toBeNull();
    expect(session.getSnapshot().saveRefused).toBeNull();
  });
});

describe("the state of a save above the size limit", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.restoreAllMocks();
  });

  const large = `${"word ".repeat(60)}\n`;
  const serialiseOf = (s: Session) => (s.client as unknown as { opts: { serialise: () => Uint8Array | null | Promise<Uint8Array | null> } }).opts.serialise;

  function open(tuning: object = {}): Session {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, maxBytes: 100, ...tuning } as never;
    const made = createSession({ ...base, testHooks: true }, markdownProfile);
    seedDocument(markdownProfile, made.client.doc, markdownProfile.parse(encode(large)));
    return made;
  }

  /** Makes the relay client report what it reports for a syncer that has (or has not) an edit to save. */
  function report(s: Session, patch: { unsaved?: boolean; syncer?: boolean }) {
    const real = s.client.status;
    vi.spyOn(s.client, "status", "get").mockReturnValue({ ...real, unsaved: false, syncer: true, ...patch });
  }

  it("shows no state and no throw for a file that is too large when the room has no edit to save", () => {
    session = open();
    report(session, { unsaved: false });
    expect(serialiseOf(session)()).toBeNull();
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("shows the state at the first edit of such a file", async () => {
    session = open();
    report(session, { unsaved: false });
    expect(serialiseOf(session)()).toBeNull();
    report(session, { unsaved: true });
    expect(() => serialiseOf(session!)()).toThrow(/limit is 100 bytes/);
    await vi.waitFor(() => expect(session!.getSnapshot().saveRefused?.code).toBe("too-large"));
  });

  async function makeLarge(s: Session) {
    report(s, { unsaved: true });
    expect(() => serialiseOf(s)()).toThrow();
    await vi.waitFor(() => expect(s.getSnapshot().saveRefused?.code).toBe("too-large"));
  }

  it("resets the state when the page loses the syncer role", async () => {
    session = open();
    await makeLarge(session);
    report(session, { syncer: false, unsaved: true });
    (session.client as unknown as { emit(type: "role", value: { syncer: boolean }): void }).emit("role", { syncer: false });
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("does not show the state for a page that is not the syncer", async () => {
    session = open();
    await makeLarge(session);
    report(session, { syncer: false, unsaved: true });
    (session.client as unknown as { emit(type: "state", value: unknown): void }).emit("state", session.client.status);
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("resets the state when the client replaces the document", async () => {
    session = open();
    await makeLarge(session);
    const previous = session.client.doc;
    (session.client as unknown as { emit(type: "doc", value: unknown): void }).emit("doc", { doc: new Y.Doc(), previous, discardedChanges: false });
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("resets the state when a later size check passes", async () => {
    session = open();
    await makeLarge(session);
    const doc = session.client.doc;
    const fragment = doc.getXmlFragment("blocknote");
    doc.transact(() => fragment.delete(0, fragment.length));
    seedDocument(markdownProfile, doc, markdownProfile.parse(encode("short\n")));
    expect(await serialiseOf(session)()).not.toBeNull();
    await vi.waitFor(() => expect(session!.getSnapshot().saveRefused).toBeNull());
  });

  async function shrink(s: Session, text: string): Promise<void> {
    const doc = s.client.doc;
    const fragment = doc.getXmlFragment("blocknote");
    doc.transact(() => fragment.delete(0, fragment.length));
    seedDocument(markdownProfile, doc, markdownProfile.parse(encode(text)));
  }

  it("pushes once after the usual quiet time when the document shrank, with no serialise of its own", async () => {
    session = open({ pushIntervalMs: 40 });
    await makeLarge(session);
    const push = vi.spyOn(session.client, "pushNow").mockResolvedValue("stored");
    const serialise = vi.spyOn(markdownProfile, "serialise");
    await shrink(session, "short\n");
    expect(push).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenCalledWith("shrunk");
    expect(serialise).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("does not serialise in a loop while the document stays too large", async () => {
    session = open({ pushIntervalMs: 40 });
    await makeLarge(session);
    const push = vi.spyOn(session.client, "pushNow").mockResolvedValue("error");
    const serialise = vi.spyOn(markdownProfile, "serialise");
    const doc = session.client.doc;
    for (let i = 0; i < 10; i++) {
      doc.getXmlFragment("blocknote").delete(0, 0);
      doc.getMap("meta").set("k", String(i));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(serialise).not.toHaveBeenCalled();
    expect(push.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(push.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("pushes within the maximum wait while the user keeps editing", async () => {
    session = open({ pushIntervalMs: 60 });
    await makeLarge(session);
    const push = vi.spyOn(session.client, "pushNow").mockResolvedValue("error");
    const doc = session.client.doc;
    for (let i = 0; i < 12 && push.mock.calls.length === 0; i++) {
      doc.getMap("meta").set("k", String(i));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(push).toHaveBeenCalled();
  });
});

describe("the gate that verifies a file with the parse before a push", () => {
  let session: Session | null = null;
  afterEach(() => {
    vi.restoreAllMocks();
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
  });

  type Serialise = () => Uint8Array | null | Promise<Uint8Array | null>;
  const serialiseOf = (s: Session) => (s.client as unknown as { opts: { serialise: Serialise } }).opts.serialise;
  const TOO_MANY: ParseError = { code: "too-complex", message: "A table has 20000 cells. The limit is 10000 cells." };
  const textOf = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes!);
  const OK: ParseResult = { ok: true, blocks: [], meta: {} };

  /** A parse that answers with the verdict that `verdict()` gives now, and counts its calls. */
  function open(verdict: () => ParseResult = () => OK) {
    watchExit();
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 40 } as never;
    const parse = vi.fn<ParseFile>(async () => verdict());
    const made = createSession({ ...base, testHooks: true }, markdownProfile, parse);
    session = made;
    write(made, "first\n");
    report(made, { unsaved: true });
    return { session: made, parse };
  }

  function write(s: Session, text: string): void {
    const doc = s.client.doc;
    const fragment = doc.getXmlFragment("blocknote");
    doc.transact(() => fragment.delete(0, fragment.length));
    seedDocument(markdownProfile, doc, markdownProfile.parse(encode(text)));
  }

  /** Makes the relay client report what it reports for a syncer that has (or has not) an edit to save. */
  function report(s: Session, patch: { unsaved?: boolean; syncer?: boolean }) {
    vi.spyOn(s.client, "status", "get").mockReturnValue({ ...s.client.status, unsaved: false, syncer: true, ...patch });
  }

  type ExitOut = { threw: unknown; value: ReturnType<Serialise> | undefined };
  let exitOut: ExitOut = { threw: undefined, value: undefined };

  /** The spy stands for the relay client at page close: it calls `serialise` in the same tick as `pushNow`. Set it before `createSession`. */
  function watchExit(): void {
    vi.spyOn(RelayClient.prototype, "pushNow").mockImplementation(function (this: RelayClient) {
      try {
        exitOut.value = (this as unknown as { opts: { serialise: Serialise } }).opts.serialise();
      } catch (error) {
        exitOut.threw = error;
      }
      return Promise.resolve("stored");
    });
  }

  function exitPush(s: Session, reason: "hidden" | "unload"): ExitOut {
    exitOut = { threw: undefined, value: undefined };
    void s.client.pushNow(reason);
    return exitOut;
  }

  it("does not push a file that the parse refuses, and sets the state with the code", async () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    expect(parse).toHaveBeenCalledOnce();
    expect(parse.mock.calls[0]![1]).toEqual(encode("first\n"));
    expect(parse.mock.calls[0]![2].check).toBe(false);
    await vi.waitFor(() => expect(session.getSnapshot().saveRefused).toEqual(TOO_MANY));
  });

  it("gives the bytes when the parse accepts the file, with no state", async () => {
    const { session } = open();
    expect(textOf(await serialiseOf(session)())).toBe("first\n");
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("does not start the worker for a file above the size limit", () => {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, maxBytes: 3 } as never;
    const parse = vi.fn<ParseFile>(async () => OK);
    session = createSession({ ...base, testHooks: true }, markdownProfile, parse);
    write(session, "first\n");
    report(session, { unsaved: true });
    expect(() => serialiseOf(session!)()).toThrow(SaveRefused);
    expect(parse).not.toHaveBeenCalled();
  });

  it("serialises and verifies one time for a document with no change, also for a refusal and a call in flight", async () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    const serialise = vi.spyOn(markdownProfile, "serialise");
    const calls = [serialiseOf(session)(), serialiseOf(session)()];
    for (const call of calls) await expect(call).rejects.toBeInstanceOf(SaveRefused);
    await expect(Promise.resolve().then(() => serialiseOf(session)())).rejects.toBeInstanceOf(SaveRefused);
    expect(parse).toHaveBeenCalledOnce();
    expect(serialise).toHaveBeenCalledOnce();
  });

  it("serialises and verifies again after an edit", async () => {
    const { session, parse } = open();
    await serialiseOf(session)();
    session.client.doc.getMap("meta").set("k", "v");
    await serialiseOf(session)();
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("pushes a file when the worker is too slow or fails: this says nothing about the file", async () => {
    for (const code of ["too-slow", "internal"] as const) {
      const { session, parse } = open(() => ({ ok: false, error: { code, message: "m" } }));
      expect(textOf(await serialiseOf(session)())).toBe("first\n");
      expect(parse).toHaveBeenCalledOnce();
      expect(session.getSnapshot().saveRefused).toBeNull();
      session.destroy();
    }
  });

  it("runs no parse, shows no state, and gives the bytes while the room has nothing to save", () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    report(session, { unsaved: false });
    expect(textOf(serialiseOf(session)() as Uint8Array)).toBe("first\n");
    expect(parse).not.toHaveBeenCalled();
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("answers a push at page close at once, with the bytes, when no verdict exists and the estimate passes", () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    const out = exitPush(session, "unload");
    expect(out.threw).toBeUndefined();
    expect(ArrayBuffer.isView(out.value)).toBe(true);
    expect(textOf(out.value as Uint8Array)).toBe("first\n");
    expect(parse).not.toHaveBeenCalled();
  });

  it("makes a hidden page wait for the parse, as a normal push does", async () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    const out = exitPush(session, "hidden");
    expect(out.value).toBeInstanceOf(Promise);
    await expect(out.value).rejects.toBeInstanceOf(SaveRefused);
    expect(parse).toHaveBeenCalledOnce();
  });

  it("makes the push at page close throw after a refusal, also after an edit that the early check did not cover, and recover after an ok verdict", async () => {
    let refuse = true;
    const { session, parse } = open(() => (refuse ? { ok: false, error: TOO_MANY } : OK));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    expect(exitPush(session, "unload").threw).toBeInstanceOf(SaveRefused);
    session.client.doc.getMap("meta").set("k", "v");
    expect(exitPush(session, "unload").threw).toBeInstanceOf(SaveRefused);
    refuse = false;
    await serialiseOf(session)();
    const out = exitPush(session, "unload");
    expect(out.threw).toBeUndefined();
    expect(ArrayBuffer.isView(out.value)).toBe(true);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it("gives the bytes at page close for a new version after an ok verdict, with no new parse", async () => {
    const { session, parse } = open();
    await serialiseOf(session)();
    session.client.doc.getMap("meta").set("k", "v");
    const out = exitPush(session, "unload");
    expect(ArrayBuffer.isView(out.value)).toBe(true);
    expect(parse).toHaveBeenCalledOnce();
  });

  it("applies the size check at page close", () => {
    watchExit();
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, maxBytes: 3 } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile, direct);
    write(session, "first\n");
    report(session, { unsaved: true });
    expect(exitPush(session, "unload").threw).toBeInstanceOf(SaveRefused);
  });

  it("verifies again after an edit and pushes when the file is fine, with the timer of the state", async () => {
    let refuse = true;
    const { session, parse } = open(() => (refuse ? { ok: false, error: TOO_MANY } : OK));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    const push = vi.spyOn(session.client, "pushNow").mockResolvedValue("stored");
    refuse = false;
    write(session, "second\n");
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("shrunk"));
    expect(textOf(await serialiseOf(session)())).toBe("second\n");
    expect(parse).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(session.getSnapshot().saveRefused).toBeNull());
  });

  it("does not parse in a loop while the document stays unchanged", async () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(parse).toHaveBeenCalledOnce();
  });

  it("resets the state when the page is not the syncer", async () => {
    const { session } = open(() => ({ ok: false, error: TOO_MANY }));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    await vi.waitFor(() => expect(session.getSnapshot().saveRefused).not.toBeNull());
    report(session, { syncer: false, unsaved: true });
    (session.client as unknown as { emit(type: "role", value: { syncer: boolean }): void }).emit("role", { syncer: false });
    expect(session.getSnapshot().saveRefused).toBeNull();
  });

  it("resets the state and the verdict when the client replaces the document", async () => {
    const { session, parse } = open(() => ({ ok: false, error: TOO_MANY }));
    await expect(serialiseOf(session)()).rejects.toBeInstanceOf(SaveRefused);
    await vi.waitFor(() => expect(session.getSnapshot().saveRefused).not.toBeNull());
    const previous = session.client.doc;
    (session.client as unknown as { emit(type: "doc", value: unknown): void }).emit("doc", { doc: new Y.Doc(), previous, discardedChanges: false });
    expect(session.getSnapshot().saveRefused).toBeNull();
    expect(exitPush(session, "unload").threw).toBeUndefined();
    expect(parse).toHaveBeenCalledOnce();
  });
});

describe("an answer of GET /api/file that refuses the file", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  it.each([
    [422, "docs-invalid", "docs-invalid"],
    [422, "docs-newer", "docs-newer"],
    [422, "docs-too-large", "docs-too-large"],
    [409, "editor-mismatch", "editor-mismatch"],
    [422, "other", null],
    [409, undefined, null],
    [500, "docs-invalid", null],
    [404, "not-found", null],
  ] as const)("maps %i %s to the refusal %s", (status, code, expected) => {
    expect(fileRefusalCode(new SeedLoadError(status, "m", code))).toBe(expected);
  });

  it("reads at most 4 KiB of an error answer of GET /api/file", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(1024).fill(32);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(chunk);
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 422 })));
    const error = await fetchFileBytes(base).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SeedLoadError);
    expect((error as SeedLoadError).code).toBeUndefined();
    expect(pulls).toBeLessThan(20);
  });

  it("asks for the file with the room of the file as a routing hint", async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("x"));
    vi.stubGlobal("fetch", fetchFn);
    await fetchFileBytes({ ...base, fileId: "a b/1" });
    expect(String(fetchFn.mock.calls[0]![0])).toMatch(/\/api\/file\?room=a%20b%2F1$/);
  });

  it("sends the room of the file with the resolve call of a conflict", async () => {
    const fetchFn = vi.fn(async (url: string) => (String(url).includes("/conflict/resolve") ? new Response(null, { status: 204 }) : new Response('{"inConflict":false,"saveStalled":false}')));
    vi.stubGlobal("fetch", fetchFn);
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, fileId: "a b/1", testHooks: true }, markdownProfile);
    expect(await session.resolveConflict(true)).toBe(true);
    const urls = fetchFn.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/conflict/resolve"));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/api\/file\/conflict\/resolve\?room=a%20b%2F1$/);
  });

  it("knows no refusal for an error that is not a seed error", () => {
    expect(fileRefusalCode(new Error("x"))).toBeNull();
    expect(fileRefusalCode(null)).toBeNull();
  });

  async function seedWith(status: number, code: string) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code, message: "m" }), { status, headers: { "Content-Type": "application/json" } })));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    await docsProfile.load?.();
    session = createSession({ ...base, fileName: "x.docs", editor: "docs", testHooks: true }, docsProfile, direct);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.waitFor(() => expect(session!.getSnapshot().localRefusal !== null || ws.frames("seeded").length > 0 || ws.closedWith !== null).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return ws;
  }

  it.each([
    [422, "docs-invalid"],
    [422, "docs-newer"],
    [422, "docs-too-large"],
    [409, "editor-mismatch"],
  ])("%i %s: the page leaves the room, shows no text, seeds nothing, and does not join again", async (status, code) => {
    const ws = await seedWith(status, code);
    const snap = session!.getSnapshot();
    expect(snap.localRefusal).toEqual({ code, text: null });
    expect(snap.refusal).toBeNull();
    expect(snap.seedFailed).toBe(false);
    expect(ws.frames("seeded")).toHaveLength(0);
    expect(ws.frames("update")).toHaveLength(0);
    const sockets = FakeSocket.instances.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(FakeSocket.instances).toHaveLength(sockets);
  });

  it("keeps the retry of the client for a 422 with another code", async () => {
    await seedWith(422, "other");
    const snap = session!.getSnapshot();
    expect(snap.localRefusal).toBeNull();
    expect(snap.seedFailed).toBe(true);
  });
});

describe("a restore and a merge after a lost room", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  const hostEvent = { type: "event", name: "host-version", payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 1, saved: true }) } as const;

  // A session that seeded from the file and recorded the host version, then lost its socket.
  async function seededThenLost() {
    const fileLoads = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/conflict")) return new Response('{"inConflict":false,"saveStalled":false}');
      fileLoads();
      return new Response("# T\n\nfile text\n");
    }));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, backoff: { minMs: 1, maxMs: 1 }, pingIntervalMs: 1e9 } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile, direct);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.waitFor(() => expect(ws.frames("seeded")).toHaveLength(1));
    ws.serve({ type: "ack", seq: 1, next: 1 });
    ws.serve({ type: "synced", next: 1 });
    ws.serve(hostEvent);
    expect(session.getSnapshot().ready).toBe(true);
    const docId = session.getSnapshot().docId;
    ws.serverClose(4410);
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    const ws2 = last();
    ws2.open();
    return { ws2, docId, fileLoads, doc: session.client.doc };
  }

  it("keeps the editor on the same document, loads no file, and shows no notice when the page restores the room", async () => {
    const { ws2, docId, fileLoads, doc } = await seededThenLost();
    expect(ws2.frames("join")[0]).toMatchObject({ epoch: "e1", hostVersion: "v1", unsaved: false });
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "e1", state: 1, restore: true }));
    expect(session!.getSnapshot().status.editable).toBe(false);
    ws2.serve({ type: "seed-request", gen: 1, mode: 1 });
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    ws2.serve({ type: "synced", next: 1 });
    const snap = session!.getSnapshot();
    expect(snap.status.state).toBe("synced");
    expect(snap.status.editable).toBe(true);
    expect(snap.doc).toBe(doc);
    expect(snap.docId).toBe(docId);
    expect(snap.ready).toBe(true);
    expect(snap.discarded).toEqual([]);
    expect(snap.seedFailed).toBe(false);
    expect(snap.localRefusal).toBeNull();
    expect(fileLoads).toHaveBeenCalledTimes(1);
    expect(ws2.frames("update")).toHaveLength(1);
    expect(ws2.frames("update")[0]!.update).toEqual(Y.encodeStateAsUpdate(doc));
  });

  it("keeps the editor on the same document when another page restored the room and the room was waiting", async () => {
    const { ws2, docId, fileLoads, doc } = await seededThenLost();
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "e1", state: 1 }));
    expect(session!.getSnapshot().status.state).toBe("waiting");
    expect(session!.getSnapshot().status.editable).toBe(false);
    ws2.serve({ type: "reset", gen: 2, epoch: "e1", state: 2 });
    ws2.serve({ type: "state", k: 1, state: Y.encodeStateAsUpdate(doc) });
    ws2.serve({ type: "synced", next: 1 });
    const snap = session!.getSnapshot();
    expect(snap.status.state).toBe("synced");
    expect(snap.doc).toBe(doc);
    expect(snap.docId).toBe(docId);
    expect(snap.discarded).toEqual([]);
    expect(fileLoads).toHaveBeenCalledTimes(1);
    expect(ws2.frames("update")).toHaveLength(0);
  });

  it("shows no error and keeps the socket while the room waits", async () => {
    const { ws2 } = await seededThenLost();
    ws2.serve(welcome({ instance: "inst2", gen: 1, epoch: "e1", state: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const snap = session!.getSnapshot();
    expect(snap.status.state).toBe("waiting");
    expect(snap.seedFailed).toBe(false);
    expect(ws2.closedWith).toBeNull();
    expect(FakeSocket.instances).toHaveLength(2);
  });
});
