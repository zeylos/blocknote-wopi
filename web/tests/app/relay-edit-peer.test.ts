// @vitest-environment jsdom
import { TextSelection } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { createCollabEditor } from "../../src/app/CollabEditor";
import { seedDocument } from "../../src/app/model";
import { insertLines } from "../../src/app/pasteInsert";
import type { Profile } from "../../src/profiles";
import { txtProfile } from "../../src/profiles/txt";
import { FakeSocket, make, syncLive } from "../../src/relay/testkit";
import { installDomPolyfills } from "../markdown/support/dom";
import { tick, viewOf } from "../markdown/support/editor";

installDomPolyfills();

beforeEach(() => {
  FakeSocket.instances = [];
});
afterEach(() => vi.useRealTimers());

function mountEditor(profile: Profile, doc: Y.Doc) {
  const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: String(doc.clientID), name: "U" }, "en", () => undefined, () => undefined);
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.isEditable = true;
  return { editor, el };
}

const linesOf = (editor: { document: unknown[] }) => (editor.document as { content: { text: string }[] }[]).map((b) => b.content.map((c) => c.text).join(""));

// The sender is a real relay client with a real editor. The receiver is a second document with a real editor.
// Each frame of the sender goes to the receiver alone, as the relay delivers it.
async function paste(lines: number, maxUpdateBytes: number) {
  const sent = make({ maxUpdateBytes, batchMs: 6 });
  const ws = syncLive(sent.client);
  const seed = new Y.Doc();
  seedDocument(txtProfile, seed, txtProfile.parse(new TextEncoder().encode("head\ntail\n")));
  Y.applyUpdate(sent.client.doc, Y.encodeStateAsUpdate(seed), "remote");
  const receiver = new Y.Doc();
  Y.applyUpdate(receiver, Y.encodeStateAsUpdate(seed));
  const A = mountEditor(txtProfile, sent.client.doc);
  const B = mountEditor(txtProfile, receiver);
  await tick(4);
  ws.sent.length = 0;
  const view = viewOf(A.editor as never);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
  const text = Array.from({ length: lines }, (_, i) => `line ${String(i).padStart(8, "0")}`).join("\n");
  insertLines(A.editor as never, text);
  await tick(2);
  await new Promise((r) => setTimeout(r, 40));
  const frames = ws.frames("update");
  for (const f of frames) {
    Y.applyUpdate(receiver, f.update, "remote");
    await tick(1);
  }
  await tick(5);
  const result = { frames: frames.length, bytes: frames.map((f) => f.update.length), a: linesOf(A.editor as never), b: linesOf(B.editor as never), state: sent.client.status.state };
  A.el.remove();
  B.el.remove();
  sent.client.destroy();
  return result;
}

describe("a paste that a second page receives", () => {
  it("goes in one frame, and the receiver keeps every line", async () => {
    const out = await paste(2000, 1 << 20);
    expect(out.b).toHaveLength(2001);
    expect(out.b).toEqual(out.a);
    expect(out.frames).toBe(1);
  }, 120_000);

  it("keeps every line with a small limit that holds the edit", async () => {
    const out = await paste(200, 64 * 1024);
    expect(out.frames).toBe(1);
    expect(out.bytes[0]!).toBeGreaterThan(20_000);
    expect(out.b).toEqual(out.a);
    expect(out.a).toHaveLength(201);
  }, 120_000);

  it("sends nothing when the edit is above the limit, and the receiver keeps its document", async () => {
    const out = await paste(2000, 64 * 1024);
    expect(out.frames).toBe(0);
    expect(out.state).toBe("closed");
    expect(out.a).toHaveLength(2001);
    expect(out.b).toEqual(["head", "tail"]);
  }, 120_000);
});
