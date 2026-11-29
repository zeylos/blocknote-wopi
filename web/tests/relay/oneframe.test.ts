import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { docsEqual, notes } from "../helpers/doc";
import { destroyAllClients, makeClient, rawReplay, waitAcked, waitFor, waitRelay, waitSynced, waitState, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

// Text that Yjs keeps as one struct, so the update of the edit holds one large item.
const bigText = (bytes: number) => "abcdefghij".repeat(bytes / 10);

test("an edit of 3 MB is one UPDATE entry, and both clients end with equal documents", async () => {
  await withServer({ relay: { compactBytes: 1 << 30, compactEntries: 100_000 } }, async (server) => {
    const [sa, sb, sc] = await Promise.all([server.launch("alice"), server.launch("bob"), server.launch("carol")]);
    const a = makeClient(sa);
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    const before = (await server.relayInfo())!.head;

    const text = bigText(3_000_000);
    notes(a.client.doc).insert(0, text);
    await waitAcked(a);
    await waitFor("bob has the edit", () => notes(b.client.doc).length >= text.length);
    expect(docsEqual(a.client.doc, b.client.doc)).toBe(true);
    expect(notes(b.client.doc).toString().startsWith(text)).toBe(true);

    const info = (await server.relayInfo())!;
    expect(info.head).toBe(before + 1);
    // A raw join with the session of a live client would replace its socket.
    const replay = await rawReplay(sc);
    const big = replay.frames.filter((f) => f.type === "entry" && f.update.length > 2_000_000);
    expect(big).toHaveLength(1);
    for (const c of [a, b]) {
      expect(c.errors).toEqual([]);
      expect(c.client.status.state).toBe("synced");
    }
  });
});

test("an edit above the limit of the client sends nothing: the writer stops and the other page keeps its document", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("bob")]);
    const a = makeClient(sa, { maxUpdateBytes: 500_000 });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    notes(a.client.doc).insert(0, "small;");
    await waitAcked(a);
    await waitFor("bob has the small edit", () => notes(b.client.doc).toString().includes("small;"));
    const before = (await server.relayInfo())!.head;

    notes(a.client.doc).insert(0, bigText(600_000));
    await waitState(a, "closed");
    expect(a.client.status.reason).toMatchObject({ action: "update-too-large" });
    expect(a.client.status.unsaved).toBe(true);
    expect(notes(a.client.doc).length).toBe(600_012);

    await waitRelay(server, "alice left the room", (i) => i.conns === 1);
    const info = (await server.relayInfo())!;
    expect(info.head).toBe(before);
    await new Promise((r) => setTimeout(r, 300));
    expect(notes(b.client.doc).toString()).toBe("small;notes:");
    expect(b.client.status.state).toBe("synced");
    expect(b.errors).toEqual([]);
  });
});
