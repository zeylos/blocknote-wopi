// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { docsProfile } from "../profiles/docs";
import type { ServerFrame } from "../relay/frames";
import { FakeSocket, last, updateOf, welcome } from "../relay/testkit";
import { installDomPolyfills } from "../../tests/markdown/support/dom";
import { seedDocument } from "./model";
import { parseInWorker } from "./parse/parse-in-worker";
import { createSession, type Config, type ParseFile, type Session } from "./session";

installDomPolyfills();

const base: Config = { fileId: "f", fileName: "x.docs", editor: "docs", userId: "u", userName: "U", canWrite: true, sessionToken: "t", apiBase: "/api", wsPath: "/ws", testHooks: true };
const direct: ParseFile = (profile, bytes, options) => parseInWorker(profile.id, bytes, { ...options, mode: "direct" });

describe("the restart of the uploads at a reconnect", () => {
  let session: Session | null = null;
  afterEach(() => {
    session?.destroy();
    session = null;
    delete window.__blocknoteWopi;
    Reflect.deleteProperty(window, "__BLOCKNOTE_WOPI_TUNING");
    FakeSocket.instances.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function reconnect(closeCode: number, answer: Partial<Extract<ServerFrame, { type: "welcome" }>>, clock?: { now: number }) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"inConflict":false,"saveStalled":false}')));
    window.__BLOCKNOTE_WOPI_TUNING = { WebSocket: FakeSocket, pushIntervalMs: 50 } as never;
    await docsProfile.load?.();
    session = createSession(base, docsProfile, direct);
    const result = docsProfile.parse(new TextEncoder().encode(JSON.stringify({ format: 1, schema: 1, blocks: [] })));
    if (!result.ok) throw new Error("refused");
    const ws = last();
    ws.open();
    ws.serve(welcome({ state: 2, canWrite: true }));
    ws.serve({ type: "entry", index: 0, update: updateOf((doc) => seedDocument(docsProfile, doc, result), 7101) } satisfies ServerFrame);
    ws.serve({ type: "synced", next: 1 });
    ws.serve({ type: "role", syncer: true });
    await vi.waitFor(() => expect(session!.client.status.state).toBe("synced"));
    const restart = vi.spyOn(session.assets!, "restartUploads");
    if (clock) vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    ws.serverClose(closeCode);
    if (clock) clock.now += 60_000;
    await vi.waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(1), { timeout: 10_000 });
    const ws2 = last();
    ws2.open();
    ws2.serve(welcome({ state: 2, canWrite: true, ...answer }));
    ws2.serve({ type: "synced", next: 1 });
    ws2.serve({ type: "role", syncer: true });
    await vi.waitFor(() => expect(session!.client.status.state).toBe("synced"));
    return restart;
  }

  it("ends the requests that started before the loss when the server did not resume the room", async () => {
    const clock = { now: 1_000_000 };
    const restart = await reconnect(1006, {}, clock);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(restart.mock.calls[0]![0]).toBe(1_000_000);
  });

  it("leaves the uploads alone when the server resumed the same room", async () => {
    const restart = await reconnect(1006, { resume: true });
    expect(restart).not.toHaveBeenCalled();
  });

  it("leaves the uploads alone at a hand-off of the room (close code 4421)", async () => {
    const restart = await reconnect(4421, {});
    expect(restart).not.toHaveBeenCalled();
  });
});
