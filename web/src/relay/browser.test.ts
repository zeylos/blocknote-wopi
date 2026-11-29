import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { attachBrowserHooks } from "./browser";
import { FakeSocket, make, pushOptions, recordingFetch, syncLive } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function fakeWindow() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = Object.assign(new EventTarget(), { document: doc });
  const fire = (target: EventTarget, type: string) => {
    const ev = new Event(type, { cancelable: true });
    target.dispatchEvent(ev);
    return ev;
  };
  return { win: win as unknown as Window, doc, fire: (type: string) => fire(win, type), fireDoc: (type: string) => fire(doc, type) };
}

async function syncerClient(canWrite = true) {
  const rec = recordingFetch();
  const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
  const ws = syncLive(client, [], { canWrite });
  if (canWrite) ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(0);
  rec.calls.length = 0;
  return { client, ws, calls: rec.calls };
}

test("beforeunload asks for a confirmation while an update has no ACK, and while the push is open", async () => {
  const { client, ws } = await syncerClient();
  const w = fakeWindow();
  attachBrowserHooks(client, w.win);
  expect(w.fire("beforeunload").defaultPrevented).toBe(false);
  client.doc.getText("t").insert(0, "x");
  expect(w.fire("beforeunload").defaultPrevented).toBe(true);
  await vi.advanceTimersByTimeAsync(10);
  expect(w.fire("beforeunload").defaultPrevented).toBe(true);
  ws.serve({ type: "ack", seq: 1, next: 2 });
  expect(client.status.unsaved).toBe(true);
  expect(w.fire("beforeunload").defaultPrevented).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(client.status.unsaved).toBe(false);
  expect(w.fire("beforeunload").defaultPrevented).toBe(false);
  client.destroy();
});

test("beforeunload does nothing for a reader", async () => {
  const { client } = await syncerClient(false);
  const w = fakeWindow();
  client.doc.getText("t").insert(0, "x");
  attachBrowserHooks(client, w.win);
  expect(w.fire("beforeunload").defaultPrevented).toBe(false);
  client.destroy();
});

test("the detach function removes the beforeunload handler", async () => {
  const { client } = await syncerClient();
  const w = fakeWindow();
  const detach = attachBrowserHooks(client, w.win);
  client.doc.getText("t").insert(0, "x");
  detach();
  expect(w.fire("beforeunload").defaultPrevented).toBe(false);
  client.destroy();
});

test("hidden and pagehide push the last edit with keepalive", async () => {
  const { client, calls } = await syncerClient();
  const w = fakeWindow();
  attachBrowserHooks(client, w.win);
  client.doc.getText("t").insert(0, "x");
  w.doc.visibilityState = "hidden";
  w.fireDoc("visibilitychange");
  w.fire("pagehide");
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.map((c) => c.keepalive)).toEqual([true, true]);
  client.destroy();
});
