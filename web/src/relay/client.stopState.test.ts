import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { FakeSocket, last, make, pushOptions, recordingFetch, syncLive, updateOf, welcome, type PushAnswer, type PushCall } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const edit = (client: { doc: Y.Doc }, text = "x") => client.doc.getText("t").insert(0, text);

async function syncer(answer: (call: PushCall, n: number) => PushAnswer | Promise<PushAnswer>, extra: Parameters<typeof make>[0] = {}) {
  let armed = false;
  const rec = recordingFetch((call, n) => (armed ? answer(call, n) : 204));
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, ...extra });
  const ws = syncLive(kit.client);
  ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(0);
  rec.calls.length = 0;
  armed = true;
  const ack = () => {
    const seq = ws.frames("update").length;
    ws.serve({ type: "ack", seq, next: seq + 1 });
  };
  return { ...kit, ws, calls: rec.calls, ack };
}

describe("a push that fails with no stop state", () => {
  const failures: Array<[string, (call: PushCall, n: number) => PushAnswer]> = [
    ["500", () => 500],
    ["502", () => 502],
    ["400", () => 400],
    ["404", () => 404],
    [
      "a network error",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];

  test.each(failures)("%s: the client is unreachable after 3 failures in sequence, and a success clears it", async (_name, answer) => {
    let fail = true;
    const { client, calls, ack } = await syncer((call, n) => (fail ? answer(call, n) : 204), { pushIntervalMs: 1000 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushUnreachable).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(2);
    expect(client.status.pushUnreachable).toBe(false);
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls).toHaveLength(3);
    expect(client.status.pushUnreachable).toBe(true);
    expect(client.status.pushStopped).toBeNull();
    fail = false;
    await vi.advanceTimersByTimeAsync(8000);
    expect(calls).toHaveLength(4);
    expect(client.status.pushUnreachable).toBe(false);
    client.destroy();
  });

  test("2 failures that span 30 s are enough", async () => {
    const { client, calls, ack } = await syncer(() => 503, { pushIntervalMs: 30_000 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);
    expect(client.status.pushUnreachable).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(2);
    expect(client.status.pushUnreachable).toBe(true);
    client.destroy();
  });

  test("a 403 stops the pushes for good and is not an unreachable server", async () => {
    const { client, calls, ack } = await syncer(() => 403, { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toHaveLength(1);
    expect(client.status.pushStopped).toBe("no-write-session");
    expect(client.status.pushUnreachable).toBe(false);
    edit(client, "more");
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    client.destroy();
  });

  test("an answer that is not a failure clears the state", async () => {
    let status: PushAnswer = 500;
    const { client, calls, ack } = await syncer(() => status, { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(1500);
    expect(client.status.pushUnreachable).toBe(true);
    status = 409;
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls.length).toBeGreaterThan(3);
    expect(client.status.pushUnreachable).toBe(false);
    expect(client.status.pushBlocked).toBe(true);
    client.destroy();
  });

  test("a refusal of the save gate does not count", async () => {
    const { client, ack, seen } = await syncer(() => 204, {
      pushIntervalMs: 100,
      serialise: () => {
        throw new Error("refused by the gate");
      },
    });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.errors.filter((e) => e.startsWith("push:")).length).toBeGreaterThan(3);
    expect(client.status.pushUnreachable).toBe(false);
    client.destroy();
  });

  test("a closed socket clears the state", async () => {
    const { client, ws, ack } = await syncer(() => 500, { pushIntervalMs: 100 });
    edit(client);
    await vi.advanceTimersByTimeAsync(10);
    ack();
    await vi.advanceTimersByTimeAsync(1500);
    expect(client.status.pushUnreachable).toBe(true);
    ws.serverClose(1006);
    expect(client.status.pushUnreachable).toBe(false);
    client.destroy();
  });
});

describe("the reason of a conflict state", () => {
  test("an event passes the reason to the application", () => {
    const { client } = make();
    const seen: unknown[] = [];
    client.on("event", (e) => seen.push(e));
    const ws = syncLive(client);
    ws.serve({ type: "event", name: "conflict-state", payload: '{"inConflict":false,"saveStalled":true,"reason":"access-lost"}' });
    expect(seen).toEqual([{ name: "conflict-state", payload: { inConflict: false, saveStalled: true, reason: "access-lost" } }]);
    client.destroy();
  });

  test("the poll gives an event when only the reason changes", async () => {
    let body = '{"inConflict":false,"saveStalled":true,"reason":"host-error"}';
    const f = (async () => new Response(body)) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const { client } = make({ fileUrl: "http://host/api/file", fetch: f });
    client.on("event", (e) => seen.push(e));
    const ws = syncLive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ name: "conflict-state", payload: { inConflict: false, saveStalled: true, reason: "host-error" } }]);
    ws.serverClose(1006);
    body = '{"inConflict":false,"saveStalled":true,"reason":"too-large"}';
    client.reconnectNow();
    last().open();
    last().serve(welcome({ resume: true }));
    last().serve({ type: "synced", next: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[1]).toEqual({ name: "conflict-state", payload: { inConflict: false, saveStalled: true, reason: "too-large" } });
    client.destroy();
  });

  test("a server that sends no reason gives a payload with no reason", async () => {
    const f = (async () => new Response('{"inConflict":true,"saveStalled":false}')) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const { client } = make({ fileUrl: "http://host/api/file", fetch: f });
    client.on("event", (e) => seen.push(e));
    syncLive(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toStrictEqual([{ name: "conflict-state", payload: { inConflict: true, saveStalled: false } }]);
    client.destroy();
  });
});

describe("a local update in a document with no replay", () => {
  const welcomed = (state: number, canWrite = true) => {
    const kit = make();
    kit.client.connect();
    last().open();
    last().serve(welcome({ state, canWrite }));
    return kit;
  };

  test.each([
    ["replay", 2],
    ["waiting", 1],
  ])("an edit in the state %s stops the client with a fatal error and queues nothing", (_name, state) => {
    const { client, seen } = welcomed(state);
    const ws = last();
    expect(client.status.state).not.toBe("synced");
    edit(client);
    expect(client.status.state).toBe("closed");
    expect(client.status.reason?.action).toBe("fatal");
    expect(seen.errors.some((e) => e.startsWith("update:"))).toBe(true);
    expect(client.status.unacked).toBe(0);
    expect(ws.frames("update")).toHaveLength(0);
    client.destroy();
  });

  test("an edit in a document that holds a replay does not stop the client", () => {
    const { client } = welcomed(2);
    last().serve({ type: "entry", index: 0, update: updateOf((d) => d.getText("t").insert(0, "one"), 7) });
    edit(client);
    expect(client.status.state).toBe("replay");
    expect(client.status.unacked).toBe(1);
    client.destroy();
  });

  test("an edit in the state synced does not stop the client", () => {
    const { client } = make();
    syncLive(client);
    edit(client);
    expect(client.status.state).toBe("synced");
    expect(client.status.unacked).toBe(1);
    client.destroy();
  });

  test("a reader alone in the solo state does not stop the client", () => {
    const { client } = welcomed(0, false);
    expect(client.status.state).toBe("solo");
    edit(client);
    expect(client.status.state).toBe("solo");
    client.destroy();
  });

  test("the seed function writes before SEEDED with no stop", async () => {
    const { client } = welcomed(1);
    last().serve({ type: "seed-request", gen: 1, mode: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(client.status.state).toBe("seeding");
    expect(client.doc.getText("t").toString()).toBe("seed");
    client.destroy();
  });
});
