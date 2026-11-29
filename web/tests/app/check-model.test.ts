// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ACCEPTED_KEY, CHECK_KEY, META_NAME, acceptanceOf, checkOf, isLocked, metaOf, seedDocument, serialiseDocument } from "../../src/app/model";
import { createSession, type Config, type ParseFile, type Session } from "../../src/app/session";
import type { CheckResult, ParseResult } from "../../src/profiles";
import { markdownProfile } from "../../src/profiles/markdown";
import { FakeSocket, last, welcome } from "../../src/relay/testkit";
import { installDomPolyfills } from "../markdown/support/dom";

installDomPolyfills();

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | null) => new TextDecoder().decode(bytes ?? new Uint8Array());
const RISKY: CheckResult = { class: "risky", items: [{ kind: "structure", line: 12, from: "list", to: "paragraph" }], total: 1 };

function parsed(text: string, check?: CheckResult): ParseResult {
  const result = markdownProfile.parse(encode(text));
  if (!result.ok || check === undefined) return result;
  return { ...result, check };
}

function seeded(text: string, check?: CheckResult): Y.Doc {
  const doc = new Y.Doc();
  seedDocument(markdownProfile, doc, parsed(text, check));
  return doc;
}

describe("the check result in the shared document", () => {
  it("writes nothing for a file with no change, so the seed is the same as before the check", () => {
    const plain = seeded("# T\n");
    const none = seeded("# T\n", { class: "none" });
    expect([...none.getMap(META_NAME).keys()].sort()).toEqual([...plain.getMap(META_NAME).keys()].sort());
    expect(none.getMap(META_NAME).has(CHECK_KEY)).toBe(false);
    expect(checkOf(none)).toBeNull();
    expect(isLocked(none)).toBe(false);
  });

  it.each([RISKY, { class: "mild", items: [{ kind: "align-left", line: 3 }], total: 1 }, { class: "unchecked", reason: "too-slow" }] as CheckResult[])("stores %j in the seed and gives it back", (check) => {
    const doc = seeded("# T\n", check);
    expect(checkOf(doc)).toEqual(check);
    expect(doc.getMap(META_NAME).get(CHECK_KEY)).toBe(JSON.stringify(check));
  });

  it("does not give the stored keys to the profile as meta", () => {
    const doc = seeded("# T\n", RISKY);
    doc.getMap<string>(META_NAME).set(ACCEPTED_KEY, JSON.stringify({ id: "u", name: "U" }));
    expect(Object.keys(metaOf(doc)).some((key) => key.startsWith("$"))).toBe(false);
    expect(metaOf(doc)).toEqual({ eol: "lf", finalNewline: "1", bom: "0" });
  });

  it("locks a risky or unchecked document until a writer accepts", () => {
    for (const check of [RISKY, { class: "unchecked", reason: "failed" }] as CheckResult[]) {
      const doc = seeded("# T\n", check);
      expect(isLocked(doc)).toBe(true);
      expect(serialiseDocument(markdownProfile, doc)).toBeNull();
      doc.getMap<string>(META_NAME).set(ACCEPTED_KEY, JSON.stringify({ id: "u", name: "Una" }));
      expect(acceptanceOf(doc)).toEqual({ id: "u", name: "Una" });
      expect(isLocked(doc)).toBe(false);
      expect(decode(serialiseDocument(markdownProfile, doc))).toBe("# T\n");
    }
  });

  it("does not lock a mild document", () => {
    const doc = seeded("# T\n", { class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 });
    expect(isLocked(doc)).toBe(false);
    expect(decode(serialiseDocument(markdownProfile, doc))).toBe("# T\n");
  });

  it("treats a stored value that it cannot read as unchecked, and keeps the document locked", () => {
    const hostile = [
      '{"class":"risky","items":[{"kind":"nope","line":1}],"total":1}',
      '{"class":"risky","items":[null],"total":1}',
      '{"class":"risky","items":[{"kind":"toString","line":1}],"total":1}',
      '{"class":"mild","items":[{"kind":"text","line":"<img>"}],"total":1}',
    ];
    for (const raw of ["not json", "{}", '{"class":"risky"}', "null", ...hostile]) {
      const doc = seeded("# T\n");
      doc.getMap<string>(META_NAME).set(CHECK_KEY, raw);
      expect(checkOf(doc), raw).toEqual({ class: "unchecked", reason: "failed" });
      expect(isLocked(doc), raw).toBe(true);
    }
  });

  it("carries the check and the choice to a copy of the document", () => {
    const doc = seeded("# T\n", RISKY);
    doc.getMap<string>(META_NAME).set(ACCEPTED_KEY, JSON.stringify({ id: "u", name: "Una" }));
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    expect(checkOf(copy)).toEqual(RISKY);
    expect(acceptanceOf(copy)).toEqual({ id: "u", name: "Una" });
  });
});

const base: Config = { fileId: "f", fileName: "notes.md", editor: "md", userId: "u1", userName: "Una", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws" };

describe("the session and the check", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
  });

  function join(canWrite: boolean, replay?: Y.Doc) {
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, canWrite, testHooks: true }, markdownProfile);
    const ws = last();
    ws.open();
    ws.serve(welcome({ canWrite }));
    if (replay) ws.serve({ type: "entry", index: 0, update: Y.encodeStateAsUpdate(replay) });
    ws.serve({ type: "synced", next: replay ? 1 : 0 });
    return ws;
  }

  it("shows the stored check and the lock in the snapshot", () => {
    join(true, seeded("# T\n", RISKY));
    expect(session!.getSnapshot().check).toEqual({ result: RISKY, accepted: null, locked: true, noticeClosed: false });
  });

  it("stores the choice of a writer in the document, as an edit that the client sends", () => {
    const ws = join(true, seeded("# T\n", RISKY));
    const sent = ws.frames("update").length;
    session!.acceptChanges();
    const check = session!.getSnapshot().check;
    expect(check.locked).toBe(false);
    expect(check.accepted).toEqual({ id: "u1", name: "Una" });
    expect(session!.client.status.localUpdates).toBeGreaterThan(0);
    expect(session!.currentText()).toBe("# T\n");
    return vi.waitFor(() => expect(ws.frames("update").length).toBeGreaterThan(sent));
  });

  it("ignores the choice of a reader", () => {
    const ws = join(false, seeded("# T\n", RISKY));
    session!.acceptChanges();
    expect(session!.getSnapshot().check.locked).toBe(true);
    expect(session!.client.status.localUpdates).toBe(0);
    expect(ws.frames("update")).toHaveLength(0);
  });

  it("ignores the choice for a document that is not locked", () => {
    join(true, seeded("# T\n", { class: "mild", items: [{ kind: "align-left", line: 1 }], total: 1 }));
    session!.acceptChanges();
    expect(session!.client.status.localUpdates).toBe(0);
    expect(session!.getSnapshot().check.accepted).toBeNull();
  });

  it("shows the choice of another user as it arrives, and keeps the notice closed once closed", () => {
    const doc = seeded("# T\n", RISKY);
    const ws = join(true, doc);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    other.getMap<string>(META_NAME).set(ACCEPTED_KEY, JSON.stringify({ id: "u2", name: "Bea" }));
    ws.serve({ type: "entry", index: 1, update: Y.encodeStateAsUpdate(other, Y.encodeStateVector(doc)) });
    expect(session!.getSnapshot().check).toMatchObject({ locked: false, accepted: { id: "u2", name: "Bea" } });
    session!.dismissCheckNotice();
    expect(session!.getSnapshot().check.noticeClosed).toBe(true);
  });

  async function seed(parse: ParseFile) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("# T\n")));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, testHooks: true }, markdownProfile, parse);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.waitFor(() => expect(ws.frames("seeded").length).toBe(1));
    return ws;
  }

  it("asks the parse for the check, and puts the result into the seed", async () => {
    const parse = vi.fn<ParseFile>(async (_profile, bytes) => parsed(decode(bytes), RISKY));
    await seed(parse);
    expect(parse.mock.calls[0]![2].check).toBe(true);
    expect(session!.getSnapshot().check.result).toEqual(RISKY);
    expect(session!.getSnapshot().check.locked).toBe(true);
  });

  it("writes no check for a file with no change", async () => {
    await seed(async (_profile, bytes) => parsed(decode(bytes), { class: "none" }));
    expect(session!.client.doc.getMap(META_NAME).has(CHECK_KEY)).toBe(false);
    expect(session!.getSnapshot().check.result).toBeNull();
  });

  it("does not ask for a check when the profile has none", async () => {
    const parse = vi.fn<ParseFile>(async (_profile, bytes) => parsed(decode(bytes)));
    const { check, ...withoutCheck } = markdownProfile;
    void check;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("# T\n")));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket } as never;
    session = createSession({ ...base, testHooks: true }, withoutCheck, parse);
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 1, gen: 1, epoch: "e1" }));
    ws.serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.waitFor(() => expect(ws.frames("seeded").length).toBe(1));
    expect(parse.mock.calls[0]![2].check).toBe(false);
    expect(session.getSnapshot().check.result).toBeNull();
  });
});
