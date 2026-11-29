import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, rng } from "../helpers/doc";
import { append, count, decode, netSwitch, text, waitAllAcked, waitEqual, waitHostHolds, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, type TestClient } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1 + Number(process.env.BN_PROPERTY_SEED_BASE ?? 0));

for (const seed of SEEDS) {
  test(`i. property: random edits, a kill, a random reconnect order (seed ${seed})`, async () => {
    const rand = rng(seed);
    const pick = (n: number) => Math.floor(rand() * n);
    const n = 3 + pick(3);
    const windowOn = rand() < 0.5;
    const externalChange = rand() < 0.2;
    await withCrashEnv({}, async ({ host, server }) => {
      await host.putFile("f-local.md", SEED_FILE);
      const nets = Array.from({ length: n }, () => netSwitch());
      const clients: TestClient[] = [];
      for (let i = 0; i < n; i++) {
        const c = makeClient(await server.launch(i % 2 === 0 ? "alice" : "carol"), {
          WebSocket: nets[i]!.WebSocket,
          pushIntervalMs: 30 + pick(300),
        });
        await waitFor(`client ${i} synced`, () => c.client.status.state === "synced");
        clients.push(c);
      }
      const acked: string[][] = clients.map(() => []);
      const all: string[] = [];
      let tokenNo = 0;
      const edit = (i: number) => {
        const token = `s${seed}n${tokenNo++};`;
        append(clients[i]!, token);
        all.push(token);
        return token;
      };
      const steps = 8 + pick(14);
      let failing = false;
      for (let step = 0; step < steps; step++) {
        const i = pick(n);
        const token = edit(i);
        if (rand() < 0.7) {
          await waitAllAcked([clients[i]!]);
          acked[i]!.push(token);
        }
        if (rand() < 0.15 && !failing) {
          failing = true;
          await host.failNext("PutFile", 503, 1000);
        }
        if (rand() < 0.3) await clients[pick(n)]!.client.pushNow();
        await sleep(pick(120));
      }
      if (rand() < 0.7) await waitAllAcked(clients);
      // A client with an empty queue holds each edit that it has seen, so these count as acknowledged to it too.
      for (let i = 0; i < n; i++) {
        if (clients[i]!.client.status.unacked !== 0) continue;
        for (const t of all) if (text(clients[i]!).includes(t) && !acked[i]!.includes(t)) acked[i]!.push(t);
      }

      if (process.env.BN_DEBUG) console.log("DBG pre-kill", seed, clients.map((c, i) => `${i}: unsaved=${c.client.hasUnsavedContent()} ver=${c.client.hostVersion()} acked=${acked[i]!.join("")} unacked=${c.client.status.unacked}`), "host", decode(await host.getFile("f-local.md")), JSON.stringify(await server.relayInfo()));
      for (const net of nets) net.offline = true;
      await server.kill();
      if (rand() < 0.5) edit(pick(n));
      if (rand() < 0.8) await host.failNext("PutFile", 0, 0);
      const hostBefore = decode(await host.getFile("f-local.md"));
      if (externalChange) await host.putFile("f-local.md", `external change ${seed}\n`);
      const putsAtStart = (await host.fakeState()).putCount;
      await server.start({ restoreWindowMs: windowOn ? 1500 : 0 });
      const order = Array.from({ length: n }, (_, i) => i).sort(() => rand() - 0.5);
      for (const i of order) {
        nets[i]!.offline = false;
        await sleep(pick(250));
      }
      await host.failNext("PutFile", 0, 0);
      await waitFor("all synced", () => clients.every((c) => c.client.status.state === "synced"), 45_000);
      await waitEqual(clients);
      await sleep(300);
      await waitEqual(clients);

      if (process.env.BN_DEBUG) console.log("DBG post", seed, windowOn, clients.map((c, i) => `${i}: discarded=${c.discarded} joins=${JSON.stringify(c.joins)} seeds=${c.seeds} states=${c.states.slice(-12)}`));
      const doc = text(clients[0]!);
      for (const t of all) expect(count(doc, t), `${t} is not doubled in ${doc}`).toBeLessThanOrEqual(1);
      const lost: string[] = [];
      for (let i = 0; i < n; i++) {
        for (const t of acked[i]!) {
          if (doc.includes(t)) continue;
          if (externalChange && hostBefore.includes(t)) continue;
          lost.push(`${t}@${i}`);
          const c = clients[i]!;
          expect(c.discarded.includes(true), `edit ${t} of client ${i} is lost with no notice (discarded ${c.discarded}) in ${doc}`).toBe(true);
          expect(
            c.previous.some((d) => d.getText("notes").toString().includes(t)),
            `the unsaved copy of client ${i} holds ${t}`,
          ).toBe(true);
        }
      }
      if (lost.length > 0 && !externalChange) {
        console.warn(`PROPERTY seed ${seed}: loss with a notice, no external change, window ${windowOn ? "on" : "off"}: ${lost.join(" ")}`);
      }
      if (externalChange) expect(decode(await host.getFile("f-local.md"))).toContain(`external change ${seed}`);

      const last = edit(0);
      await waitFor("the last edit is acknowledged", () => clients[0]!.client.status.unacked === 0);
      await waitEqual(clients);
      await waitHostHolds(host, clients[0]!, Math.min(putsAtStart, (await host.fakeState()).putCount) - 1);
      for (const c of clients) expect(text(c)).toBe(decode(await host.getFile("f-local.md")));
      expect(count(decode(await host.getFile("f-local.md")), last)).toBe(1);
    });
  });
}
