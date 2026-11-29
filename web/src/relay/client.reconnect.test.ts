import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { attachBrowserHooks } from "./browser";
import { PROTOCOL_VERSION } from "./frames";
import { FakeSocket, last, make, pushOptions, recordingFetch, updateOf, welcome } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const entry = (index: number) => ({ type: "entry", index, update: updateOf((d) => d.getText("t").insert(0, `e${index}`), 1000 + index) }) as const;
const hostEvent = {
  type: "event" as const,
  name: "host-version",
  payload: JSON.stringify({ version: "v1", epoch: "e1", instance: "inst", coverPos: 3, saved: true }),
};
const text = (d: Y.Doc) => d.getText("t").toString();

// A writer that holds a document, a record of the host file, and the syncer role.
function holder(answer: () => number | { status: number; code: string } = () => 204, extra = {}) {
  const rec = recordingFetch(answer);
  const kit = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9, ...extra });
  kit.client.connect();
  const ws = last();
  ws.open();
  ws.serve(welcome());
  for (let i = 0; i < 3; i++) ws.serve(entry(i));
  ws.serve({ type: "synced", next: 3 });
  ws.serve(hostEvent);
  ws.serve({ type: "role", syncer: true });
  return { ...kit, ws, calls: rec.calls };
}

describe("the close code 4421", () => {
  test("the first try connects at once with a JOIN and the claim", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    const before = FakeSocket.instances.length;
    p.ws.serverClose(4421, "not the owner");
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances.length).toBe(before + 1);
    const ws2 = last();
    ws2.open();
    expect(ws2.frames("join")[0]).toMatchObject({ version: PROTOCOL_VERSION, hostVersion: "v1", unsaved: false, epoch: "e1" });
    p.client.destroy();
  });

  test("a second 4421 in sequence waits for the back-off", async () => {
    const p = holder();
    p.ws.serverClose(4421);
    await vi.advanceTimersByTimeAsync(0);
    const ws2 = last();
    ws2.open();
    ws2.serverClose(4421);
    await vi.advanceTimersByTimeAsync(0);
    const count = FakeSocket.instances.length;
    expect(p.client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(600);
    expect(FakeSocket.instances.length).toBe(count + 1);
    p.client.destroy();
  });

  test("a 4421 after a new sync is at once again", async () => {
    const p = holder();
    p.ws.serverClose(4421);
    await vi.advanceTimersByTimeAsync(0);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ instance: "inst2", resume: false }));
    ws2.serve({ type: "synced", next: 0 });
    const count = FakeSocket.instances.length;
    ws2.serverClose(4421);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances.length).toBe(count + 1);
    p.client.destroy();
  });

  test("another close code keeps the back-off", async () => {
    const p = holder();
    const count = FakeSocket.instances.length;
    p.ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.client.status.state).toBe("reconnecting");
    expect(FakeSocket.instances.length).toBe(count);
    p.client.destroy();
  });
});

describe("a refusal before the WebSocket upgrade", () => {
  test("a failed connect (HTTP 421 gives the close code 1006) waits for the back-off", async () => {
    const { client } = make();
    client.connect();
    last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances.length).toBe(1);
    expect(client.status.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeSocket.instances.length).toBe(2);
    client.destroy();
  });
});

describe("a push that gets 409 with no RESET", () => {
  const stale = () => ({ status: 409, code: "stale" });

  test("the page closes its socket and connects again after 10 s", async () => {
    const p = holder(stale);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.client.status.pushBlocked).toBe(true);
    await vi.advanceTimersByTimeAsync(9900);
    expect(p.ws.closedWith).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(p.ws.closedWith).toBe(4000);
    expect(p.client.status.state).toBe("reconnecting");
    expect(p.client.status.pushBlocked).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(last()).not.toBe(p.ws);
    p.client.destroy();
  });

  test("a RESET inside the 10 s keeps the socket", async () => {
    const p = holder(stale);
    await vi.advanceTimersByTimeAsync(0);
    p.ws.serve({ type: "reset", gen: 2, epoch: "e2", state: 1 });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.ws.closedWith).toBeNull();
    p.client.destroy();
  });

  test("a close inside the 10 s makes no second close", async () => {
    const p = holder(stale);
    await vi.advanceTimersByTimeAsync(0);
    p.ws.serverClose(4421);
    await vi.advanceTimersByTimeAsync(0);
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ instance: "inst2" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.ws.closedWith).toBeNull();
    expect(ws2.closedWith).toBeNull();
    p.client.destroy();
  });

  test("the code editor-mismatch is no stale push and starts no timer", async () => {
    const p = holder(() => ({ status: 409, code: "editor-mismatch" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.ws.closedWith).toBeNull();
    expect(p.client.status.pushBlocked).toBe(false);
    p.client.destroy();
  });

  test("the page that connects again can push after the new sync", async () => {
    let status = 409;
    const p = holder(() => ({ status, code: "stale" }));
    await vi.advanceTimersByTimeAsync(10_500);
    status = 204;
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ instance: "inst2", resume: false }));
    ws2.serve({ type: "synced", next: 0 });
    ws2.serve({ type: "role", syncer: true });
    const count = p.calls.length;
    ws2.serve({ type: "ack", seq: 1, next: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(p.client.status.pushBlocked).toBe(false);
    expect(p.calls.length).toBeGreaterThan(count);
    p.client.destroy();
  });
});

describe("the reconnect delay", () => {
  async function failures(count: number): Promise<number[]> {
    const delays: number[] = [];
    for (let i = 0; i < count; i++) {
      last().serverClose(1006);
      const n = FakeSocket.instances.length;
      const began = Date.now();
      while (FakeSocket.instances.length === n) await vi.advanceTimersByTimeAsync(50);
      delays.push(Date.now() - began);
    }
    return delays;
  }

  test("a writer that holds a document with an epoch waits 3 s at most", async () => {
    const p = holder();
    const delays = await failures(9);
    expect(Math.max(...delays)).toBeLessThanOrEqual(3050);
    expect(delays.at(-1)).toBeGreaterThanOrEqual(2950);
    p.client.destroy();
  });

  test("a page with no document keeps the limit of 10 s", async () => {
    const { client } = make();
    client.connect();
    const delays = await failures(9);
    expect(Math.max(...delays)).toBeGreaterThan(9000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(10_050);
    client.destroy();
  });

  test("a reader that holds a document keeps the limit of 10 s", async () => {
    const { client } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ canWrite: false }));
    for (let i = 0; i < 3; i++) ws.serve(entry(i));
    ws.serve({ type: "synced", next: 3 });
    const delays = await failures(9);
    expect(Math.max(...delays)).toBeGreaterThan(9000);
    client.destroy();
  });

  test("a writer in a room with no epoch keeps the limit of 10 s", async () => {
    const { client } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ epoch: "", state: 1 }));
    const delays = await failures(9);
    expect(Math.max(...delays)).toBeGreaterThan(9000);
    client.destroy();
  });

  test("the option maxMs below 3 s still wins", async () => {
    const p = holder(() => 204, { backoff: { minMs: 100, maxMs: 400 } });
    const delays = await failures(6);
    expect(Math.max(...delays)).toBeLessThanOrEqual(450);
    p.client.destroy();
  });
});

describe("the content that the server memory lacks", () => {
  test("a clean writer holds none, an edit makes it true, the ACK and the stored file make it false", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    const seen: boolean[] = [];
    p.client.on("edits", (e) => seen.push(e.unstored));
    expect(p.client.holdsUnstoredEdits()).toBe(false);
    p.client.doc.getText("t").insert(0, "x");
    expect(p.client.holdsUnstoredEdits()).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 4 });
    expect(p.client.holdsUnstoredEdits()).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(p.client.holdsUnstoredEdits()).toBe(false);
    expect(seen).toEqual([true, false]);
    p.client.destroy();
  });

  test("a page that is only offline with no local edit holds none", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    p.ws.serverClose(1006);
    expect(p.client.status.state).toBe("reconnecting");
    expect(p.client.holdsUnstoredEdits()).toBe(false);
    p.client.destroy();
  });

  test("a page that edits offline holds true", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    p.ws.serverClose(1006);
    p.client.doc.getText("t").insert(0, "off");
    expect(p.client.holdsUnstoredEdits()).toBe(true);
    expect(text(p.client.doc)).toContain("off");
    p.client.destroy();
  });

  test("a reader holds none", async () => {
    const { client } = make({ ...pushOptions(), pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome({ canWrite: false }));
    ws.serve({ type: "synced", next: 0 });
    client.doc.getText("t").insert(0, "x");
    expect(client.holdsUnstoredEdits()).toBe(false);
    client.destroy();
  });

  test("a syncer that only got the edit of another page holds none", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    p.ws.serve({ type: "entry", index: 3, update: updateOf((d) => d.getText("t").insert(0, "other"), 77) });
    expect(p.client.status.unsaved).toBe(true);
    expect(p.client.holdsUnstoredEdits()).toBe(false);
    p.client.destroy();
  });

  test("a page with no file push holds true only while an update has no ACK", async () => {
    const { client } = make({ pingIntervalMs: 1e9 });
    client.connect();
    const ws = last();
    ws.open();
    ws.serve(welcome());
    ws.serve(entry(0));
    ws.serve({ type: "synced", next: 1 });
    client.doc.getText("t").insert(0, "x");
    expect(client.holdsUnstoredEdits()).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: 1, next: 2 });
    expect(client.holdsUnstoredEdits()).toBe(false);
    client.destroy();
  });
});

describe("the beforeunload handler of the browser hooks", () => {
  function countingWindow() {
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const target = new EventTarget();
    const listeners = new Set<EventListenerOrEventListenerObject>();
    const win = Object.assign(target, { document: doc });
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    target.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      if (type === "beforeunload") listeners.add(fn);
      add(type, fn, o as never);
    }) as typeof target.addEventListener;
    target.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, o?: unknown) => {
      if (type === "beforeunload") listeners.delete(fn);
      remove(type, fn, o as never);
    }) as typeof target.removeEventListener;
    const fire = (type: string) => {
      const ev = new Event(type, { cancelable: true });
      target.dispatchEvent(ev);
      return ev;
    };
    return { win: win as unknown as Window, listeners, fire };
  }

  test("it exists only while the page holds edits", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    const w = countingWindow();
    const detach = attachBrowserHooks(p.client, w.win);
    expect(w.listeners.size).toBe(0);
    expect(w.fire("beforeunload").defaultPrevented).toBe(false);
    p.client.doc.getText("t").insert(0, "x");
    expect(w.listeners.size).toBe(1);
    expect(w.fire("beforeunload").defaultPrevented).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    p.ws.serve({ type: "ack", seq: 1, next: 4 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(w.listeners.size).toBe(0);
    p.client.doc.getText("t").insert(0, "y");
    expect(w.listeners.size).toBe(1);
    detach();
    expect(w.listeners.size).toBe(0);
    p.client.destroy();
  });

  test("the handler registers at once when the page holds edits at the attach", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    p.client.doc.getText("t").insert(0, "x");
    const w = countingWindow();
    attachBrowserHooks(p.client, w.win);
    expect(w.listeners.size).toBe(1);
    p.client.destroy();
  });

  test("the pagehide push still runs while the guard is on", async () => {
    const p = holder();
    await vi.advanceTimersByTimeAsync(0);
    p.calls.length = 0;
    const w = countingWindow();
    attachBrowserHooks(p.client, w.win);
    p.client.doc.getText("t").insert(0, "x");
    w.fire("pagehide");
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls.map((c) => c.url.includes("exit=1"))).toEqual([true]);
    p.client.destroy();
  });
});
