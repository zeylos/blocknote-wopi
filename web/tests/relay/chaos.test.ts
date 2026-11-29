import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, docsEqual, randomEdit, rng, snapshotOf } from "../helpers/doc";
import {
  destroyAllClients,
  flakyWebSocket,
  makeClient,
  rawReplay,
  tick,
  waitFor,
  waitSynced,
  withServer,
  type FlakyControl,
  type TestClient,
} from "../helpers/relay";
import { buildServer, type LaunchedSession } from "../helpers/server";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

for (const seed of [1, 2, 3]) {
  test(`12. random edits, cuts, blackholes, and restarts of writers converge (seed ${seed})`, async () => {
    let phase = "start";
    let clients: TestClient[] = [];
    let late: TestClient | undefined;
    const watchdog = setTimeout(() => {
      const rows = [...clients, ...(late ? [late] : [])].map((c, i) => {
        const st = c.client.status;
        return `client ${i}: ${st.state}, unacked ${st.unacked}, epoch ${st.epoch}, gen ${st.gen}, closes ${c.closes.slice(-4)}`;
      });
      console.error(`chaos seed ${seed} still runs after 100 s in phase "${phase}"\n${rows.join("\n")}`);
    }, 100_000);
    await withServer({ relay: { compactEntries: 25 } }, async (server) => {
      const sessions: LaunchedSession[] = await Promise.all([1, 2, 3, 4].map(() => server.launch("alice")));
      const reader = await server.launch("bob");
      await server.setHostContent(sessions[0]!, SEED_FILE);
      const flakies: FlakyControl[] = sessions.map(() => flakyWebSocket());
      const spawn = (i: number): TestClient =>
        makeClient(sessions[i]!, { WebSocket: flakies[i]!.WebSocket, backoff: { minMs: 10, maxMs: 80, delayedMs: 80 } });
      clients = sessions.map((_, i) => spawn(i));
      await Promise.all(clients.map(waitSynced));

      const r = rng(seed);
      // The editor is read-only outside the state synced, so no page edits before its replay.
      const edit = (c: TestClient, tag: string) => {
        if (c.client.status.editable) randomEdit(c.client.doc, r, tag);
      };
      for (let step = 0; step < 220; step++) {
        phase = `step ${step}`;
        const i = Math.floor(r() * clients.length);
        const c = clients[i]!;
        const p = r();
        if (p < 0.72) {
          edit(c, `c${i}s${step}`);
        } else if (p < 0.8) {
          flakies[i]!.cut();
        } else if (p < 0.86) {
          flakies[i]!.blackhole = true;
          edit(c, `c${i}b${step}`);
          flakies[i]!.blackhole = false;
          flakies[i]!.cut();
        } else if (p < 0.9) {
          c.destroy();
          // A page reload gets a new session token from a new launch.
          sessions[i] = await server.launch("alice");
          clients[i] = spawn(i);
        } else {
          c.client.awareness.setLocalStateField("cursor", step);
        }
        if (step % 4 === 0) await tick();
      }

      phase = "final sync";
      for (const c of clients) c.client.reconnectNow();
      await Promise.all(clients.map(waitSynced));
      await waitFor("all documents are equal and acknowledged", () =>
        clients.every((c) => c.client.status.unacked === 0 && docsEqual(c.client.doc, clients[0]!.client.doc)),
      );
      phase = "late reader";
      late = makeClient(reader);
      await waitSynced(late);
      phase = "raw replay";
      expect(snapshotOf(late.client.doc)).toBe(snapshotOf(clients[0]!.client.doc));
      const replay = await rawReplay(reader);
      expect(snapshotOf(replay.doc)).toBe(snapshotOf(clients[0]!.client.doc));
      expect((await server.relayInfo())?.clientErrors).toBe(0);
      for (const c of [...clients, late]) expect(c.errors).toEqual([]);
    }).finally(() => clearTimeout(watchdog));
  });
}
