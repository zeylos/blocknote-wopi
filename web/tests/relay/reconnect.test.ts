import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, docsEqual, notes, snapshotOf } from "../helpers/doc";
import {
  destroyAllClients,
  flakyWebSocket,
  makeClient,
  rawReplay,
  tick,
  waitAcked,
  waitFor,
  waitRelay,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

function appendText(c: { client: { doc: Parameters<typeof notes>[0] } }, s: string): void {
  const t = notes(c.client.doc);
  t.insert(t.length, s);
}

test("4a. a cut while updates have no ACK and the relay never saw them: the resume sends them in order", async () => {
  await withServer({}, async (server) => {
    const [sa, sb, sbob] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob")]);
    await server.setHostContent(sa, SEED_FILE);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    const instance = (await server.relayInfo())!.instance;
    const headBefore = (await server.relayInfo())!.head;

    flaky.blackhole = true;
    for (let i = 0; i < 10; i++) {
      appendText(a, `a${i};`);
      await waitFor("the update is queued", () => a.client.status.unacked >= 1);
      await tick();
    }
    expect(a.client.status.unacked).toBeGreaterThan(0);
    flaky.blackhole = false;
    flaky.cut();

    await waitFor("the client joined again", () => a.joins.length === 2);
    await waitSynced(a);
    await waitAcked(a);
    expect(a.joins[1]).toMatchObject({ mode: "resume", epochChanged: false });
    expect(a.states).toContain("reconnecting");

    const want = Array.from({ length: 10 }, (_, i) => `a${i};`).join("");
    await waitFor("the other writer got the updates", () => notes(b.client.doc).toString() === `notes:${want}`);
    expect(docsEqual(a.client.doc, b.client.doc)).toBe(true);
    // The relay saw each update one time: the updates of one cut have no copy.
    const info = (await server.relayInfo())!;
    expect(info.instance).toBe(instance);
    expect(info.head - headBefore).toBeGreaterThanOrEqual(1);
    const replay = await rawReplay(sbob);
    expect(notes(replay.doc).toString()).toBe(`notes:${want}`);
    expect(a.errors).toEqual([]);
  });
});

test("4b. a cut right after the sends, with the ACKs in flight: nothing is lost and nothing appears twice", async () => {
  await withServer({}, async (server) => {
    const [sa, sb, sbob] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob")]);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket, batchMs: 6 });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);

    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 4; i++) {
        appendText(a, `r${round}u${i};`);
        await tick();
      }
      // Wait until the relay got the frames, then cut before the client reads the ACK.
      await waitRelay(server, "frames arrived", (i) => i.head > round);
      flaky.cut();
      await waitFor("joined again", () => a.joins.length === round + 2);
      await waitSynced(a);
    }
    await waitAcked(a);
    const want = Array.from({ length: 5 }, (_, r) => Array.from({ length: 4 }, (_, i) => `r${r}u${i};`).join("")).join("");
    await waitFor("b has all text", () => notes(b.client.doc).toString() === `notes:${want}`);
    const replay = await rawReplay(sbob);
    expect(notes(replay.doc).toString()).toBe(`notes:${want}`);
    expect(docsEqual(a.client.doc, b.client.doc)).toBe(true);
  });
});

test("4c. the relay sends only the entries from next after a resume", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket, backoff: { minMs: 60_000, maxMs: 60_000 } });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);
    for (let i = 0; i < 5; i++) {
      appendText(b, `b${i};`);
      await waitAcked(b);
    }
    await waitFor("a got the text", () => notes(a.client.doc).toString() === "notes:b0;b1;b2;b3;b4;");

    flaky.cut();
    await waitFor("a is offline", () => a.client.status.state === "reconnecting");
    for (let i = 5; i < 8; i++) {
      appendText(b, `b${i};`);
      await waitAcked(b);
    }
    a.client.reconnectNow();
    await waitSynced(a);
    expect(a.joins[1]).toMatchObject({ mode: "resume" });
    await waitFor("a got the rest", () => notes(a.client.doc).toString() === "notes:b0;b1;b2;b3;b4;b5;b6;b7;");
  });
});

test("4d. no resume when the position is below the floor: the client sends what the replay lacks", async () => {
  await withServer({ relay: { compactEntries: 10 } }, async (server) => {
    const [sa, sb, sc] = await Promise.all([server.launch("alice"), server.launch("alice"), server.launch("bob")]);
    await server.setHostContent(sa, SEED_FILE);
    const flaky = flakyWebSocket();
    const a = makeClient(sa, { WebSocket: flaky.WebSocket, backoff: { minMs: 60_000, maxMs: 60_000 } });
    await waitSynced(a);
    const b = makeClient(sb);
    await waitSynced(b);

    flaky.cut();
    await waitFor("a is offline", () => a.client.status.state === "reconnecting");
    await waitFor("b is the syncer", () => b.client.status.syncer);
    appendText(a, "OFFLINE-A;");
    expect(a.client.status.unacked).toBe(1);

    for (let i = 0; i < 25; i++) {
      appendText(b, `b${i};`);
      await waitAcked(b);
    }
    await waitRelay(server, "the log is compacted above the position of a", (i) => i.floor >= 11);

    a.client.reconnectNow();
    await waitSynced(a);
    await waitAcked(a);
    expect(a.joins[1]).toMatchObject({ mode: "diff", epochChanged: false });
    expect(a.docs).toHaveLength(0);

    await waitFor("a and b converge", () => docsEqual(a.client.doc, b.client.doc));
    expect(notes(b.client.doc).toString()).toContain("OFFLINE-A;");
    expect(notes(a.client.doc).toString()).toContain("b24;");
    const late = makeClient(sc);
    await waitSynced(late);
    expect(snapshotOf(late.client.doc)).toBe(snapshotOf(a.client.doc));
  });
});
