import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeSocket, make, pushOptions, recordingFetch, syncLive } from "./testkit";

beforeEach(() => {
  FakeSocket.instances = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const param = (url: string, name: string) => new URL(url).searchParams.get(name);

// Model of the server rule for one epoch: a lower pos gets 200, and so does an equal pos from the same session with a lower n.
function serverModel() {
  let stored = 0;
  let storedN = 0;
  let file = "";
  return {
    put(url: string, body: string): number {
      const pos = Number(param(url, "pos"));
      const n = Number(param(url, "n"));
      if (pos < stored || (pos === stored && n < storedN)) return 200;
      stored = pos;
      storedN = n;
      file = body;
      return 204;
    },
    get file() {
      return file;
    },
  };
}

test("two pushes at one position carry rising counters, so the later request wins at the server", async () => {
  const bodies: string[] = [];
  const releases: Array<() => void> = [];
  const rec = recordingFetch(async () => {
    await new Promise<void>((r) => releases.push(r));
    return 204;
  });
  const { client } = make({
    ...pushOptions({
      fetch: rec.fetch,
      serialise: () => {
        const text = client.doc.getText("t").toString();
        bodies.push(text);
        return new TextEncoder().encode(text);
      },
    }),
    pingIntervalMs: 1e9,
  });
  const ws = syncLive(client);
  ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(0);
  releases.splice(0).forEach((r) => r());
  await vi.advanceTimersByTimeAsync(0);
  rec.calls.length = 0;
  bodies.length = 0;

  client.doc.getText("t").insert(0, "A");
  await vi.advanceTimersByTimeAsync(10);
  ws.serve({ type: "ack", seq: 1, next: 2 });
  await vi.advanceTimersByTimeAsync(2000);
  client.doc.getText("t").insert(1, "B");
  const unload = client.pushNow("unload");
  await vi.advanceTimersByTimeAsync(0);

  expect(rec.calls.map((c) => Number(param(c.url, "pos")))).toEqual([2, 2]);
  const ns = rec.calls.map((c) => Number(param(c.url, "n")));
  expect(ns[1]).toBeGreaterThan(ns[0]!);

  const server = serverModel();
  server.put(rec.calls[1]!.url, bodies[1]!);
  server.put(rec.calls[0]!.url, bodies[0]!);
  expect(server.file).toBe("AB");
  releases.forEach((r) => r());
  await unload;
  client.destroy();
});

test("n starts at 1 and rises by one for each push request; exit=1 marks the push at unload only", async () => {
  const rec = recordingFetch(async () => 204);
  const { client } = make({ ...pushOptions({ fetch: rec.fetch }), pingIntervalMs: 1e9 });
  const ws = syncLive(client);
  ws.serve({ type: "role", syncer: true });
  await vi.advanceTimersByTimeAsync(0);

  for (const [i, reason] of (["manual", "hidden", "unload"] as const).entries()) {
    client.doc.getText("t").insert(i, "x");
    await vi.advanceTimersByTimeAsync(10);
    ws.serve({ type: "ack", seq: i + 1, next: i + 2 });
    await vi.advanceTimersByTimeAsync(10);
    await client.pushNow(reason);
  }
  const urls = rec.calls.map((c) => c.url);
  expect(urls.map((u) => Number(param(u, "n")))).toEqual(urls.map((_, i) => i + 1));
  expect(urls.map((u) => param(u, "exit"))).toEqual(urls.map((_, i) => (i === urls.length - 1 ? "1" : null)));
  client.destroy();
});
