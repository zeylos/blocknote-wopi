import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, serialise } from "../helpers/doc";
import { append, decode, text, waitAllAcked, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";
import { FrameType } from "../../src/relay/frames";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

// A socket that can stop the delivery of log entries, as a socket that dies after the event and before the next entry.
function entryFilter() {
  const ctl = { dropEntries: false, WebSocket: undefined as unknown as typeof WebSocket };
  class Filtered extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      let handler: ((ev: MessageEvent) => void) | null = null;
      this.addEventListener("message", (ev) => {
        const data = (ev as MessageEvent).data;
        if (ctl.dropEntries && data instanceof ArrayBuffer && new Uint8Array(data)[0] === FrameType.Entry) return;
        handler?.(ev as MessageEvent);
      });
      Object.defineProperty(this, "onmessage", {
        configurable: true,
        get: () => handler,
        set: (fn: ((ev: MessageEvent) => void) | null) => (handler = fn),
      });
    }
  }
  ctl.WebSocket = Filtered;
  return ctl;
}

// session.ts delays a push while the images upload again. The wait is `beforePush`: the client reads `pos` after it, in the
// same step as the call of `serialise`. An entry that arrives during the wait must be in `pos`, or the file would hold
// entries above `pos`, and a page that lacks them would restore alone and drop them from the host file.
test("a push that waits before it reads the position does not cover entries above its position", async () => {
  await withCrashEnv({}, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const PUSH = { pushIntervalMs: 50 };
    let holdUntil: ((doc: string) => boolean) | null = null;
    let waits = 0;
    // After the held push, later pushes wait, so that the save of the held push reaches the host alone.
    let blockLater = false;
    const a = makeClient(await server.launch("alice"), {
      ...PUSH,
      beforePush: async () => {
        waits++;
        const until = holdUntil;
        if (until) {
          holdUntil = null;
          await waitFor("the late entry reached the syncer", () => until(text(a)));
          blockLater = true;
          return;
        }
        if (blockLater) await waitFor("the test releases the later pushes", () => !blockLater, 60_000);
      },
      serialise: () => serialise(a.client.doc),
    });
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), PUSH);
    await waitSynced(b);
    const net = entryFilter();
    const c = makeClient(await server.launch("alice"), { ...PUSH, WebSocket: net.WebSocket });
    await waitSynced(c);
    append(a, "A1;");
    await waitFor("save of A1", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("all pages know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent() && !c.client.hasUnsavedContent());

    holdUntil = (doc) => doc.includes("X;");
    const waitsBefore = waits;
    append(a, "A2;");
    await waitAllAcked([a]);
    await waitFor("c holds A2", () => text(c).includes("A2;"));
    await waitFor("the push of the syncer waits before it reads the position", () => waits > waitsBefore && holdUntil === null);
    net.dropEntries = true;
    append(b, "X;");
    await waitAllAcked([b]);
    await waitFor("the host file holds X", async () => decode(await host.getFile("f-local.md")).includes("X;"), 30_000);
    await waitFor("c records the version of that file", () => c.client.hostVersion() !== "" && !c.client.hasUnsavedContent(), 10_000)
      .catch(() => undefined);
    const record = (c.client as unknown as { hostRecord: unknown; next: number }).hostRecord;
    const cNext = (c.client as unknown as { next: number }).next;
    const hostBefore = decode(await host.getFile("f-local.md"));
    console.log(`c: next ${cNext}, record ${JSON.stringify(record)}, holds X: ${text(c).includes("X;")}; host holds X: ${hostBefore.includes("X;")}`);

    blockLater = false;
    // A and B close their tabs; the server dies.
    a.destroy();
    b.destroy();
    await server.kill();
    await server.start({ restoreWindowMs: 3000 });
    await waitSynced(c);
    append(c, "C3;");
    await waitFor("a save after the restore", async () => decode(await host.getFile("f-local.md")).includes("C3;"), 30_000);
    const after = decode(await host.getFile("f-local.md"));
    console.log(`host after: ${after}; c docs events ${c.docs.length}`);
    // A refused restore (a notice and a file seed from the host file) is a correct result too; only the loss is wrong.
    // The safety rule: the restore must not drop content that the host file held.
    expect(after, "X was in the host file before the crash").toContain("X;");
  });
});
