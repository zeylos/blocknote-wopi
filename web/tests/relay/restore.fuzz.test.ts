import { afterEach, beforeAll, expect, test, vi } from "vitest";
import * as Y from "yjs";
import { SEED_FILE, docsEqual, notes, randomEdit, rng } from "../helpers/doc";
import { count, decode, text, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, type TestClient } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";
import { FrameType } from "../../src/relay/frames";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const BASE = Number(process.env.BN_RESTORE_SEED_BASE ?? 100);
const SEEDS = Array.from({ length: Number(process.env.BN_RESTORE_SEEDS ?? 12) }, (_, i) => BASE + i);

// A socket with the faults of this test: lost ACK frames, a lost SEEDED, a cut.
interface Faults {
  WebSocket: typeof WebSocket;
  dropAcks: boolean;
  dropSeeded: boolean;
  cut(): void;
}

function faulty(): Faults {
  const sockets: WebSocket[] = [];
  const f: Faults = { dropAcks: false, dropSeeded: false, cut: () => sockets[sockets.length - 1]?.close(4000, "cut"), WebSocket: undefined as never };
  class Faulty extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
      let handler: ((ev: MessageEvent) => void) | null = null;
      this.addEventListener("message", (ev) => {
        const d = (ev as MessageEvent).data;
        if (f.dropAcks && d instanceof ArrayBuffer && new Uint8Array(d)[0] === FrameType.Ack) return;
        handler?.(ev as MessageEvent);
      });
      Object.defineProperty(this, "onmessage", {
        configurable: true,
        get: () => handler,
        set: (fn: ((ev: MessageEvent) => void) | null) => (handler = fn),
      });
    }
    override send(data: Parameters<WebSocket["send"]>[0]): void {
      if (f.dropSeeded && data instanceof Uint8Array && data[0] === FrameType.Seeded) return;
      super.send(data);
    }
  }
  f.WebSocket = Faulty;
  return f;
}

for (const seed of SEEDS) {
  test(`restore property: lost acks, deletes, formats, reloads, a dying seeder, one or two kills (seed ${seed})`, async () => {
    const rand = rng(seed);
    const pick = (n: number) => Math.floor(rand() * n);
    const n = 2 + pick(3);
    await withCrashEnv({ relay: { seedTimeoutMs: 1500 } }, async ({ host, server }) => {
      await host.putFile("f-local.md", SEED_FILE);
      const faults: Faults[] = [];
      const clients: (TestClient | null)[] = [];
      const open = async (i: number) => {
        faults[i] = faulty();
        const c = makeClient(await server.launch(i % 2 === 0 ? "alice" : "carol"), {
          WebSocket: faults[i]!.WebSocket,
          pushIntervalMs: 30 + pick(200),
        });
        clients[i] = c;
        return c;
      };
      for (let i = 0; i < n; i++) {
        const c = await open(i);
        await waitFor(`client ${i} synced`, () => c.client.status.state === "synced");
      }
      const deleted = new Set<string>();
      let tokenNo = 0;
      const live = () => clients.filter((c): c is TestClient => c !== null);
      const doEdit = (c: TestClient) => {
        const r = rand();
        if (r < 0.55) {
          const t = notes(c.client.doc);
          t.insert(pick(t.length + 1) === 0 ? t.length : t.length, `s${seed}t${tokenNo++};`);
        } else if (r < 0.7) {
          const t = notes(c.client.doc);
          const s = t.toString();
          const tokens = s.match(/s\d+t\d+;/g) ?? [];
          if (tokens.length > 0) {
            const tok = tokens[pick(tokens.length)]!;
            t.delete(s.indexOf(tok), tok.length);
            deleted.add(tok);
          }
        } else {
          randomEdit(c.client.doc, rand, `s${seed}r${tokenNo++}`);
        }
      };
      const rounds = 1 + (rand() < 0.35 ? 1 : 0);
      for (let round = 0; round < rounds; round++) {
        const steps = 6 + pick(12);
        for (let step = 0; step < steps; step++) {
          const cs = live();
          const c = cs[pick(cs.length)]!;
          const i = clients.indexOf(c);
          if (rand() < 0.15) faults[i]!.dropAcks = true;
          if (c.client.status.state === "synced") doEdit(c);
          if (rand() < 0.1) await host.failNext("PutFile", 503, 1000);
          if (rand() < 0.1) await host.failNext("PutFile", 0, 0);
          if (rand() < 0.2) await c.client.pushNow();
          await sleep(pick(150));
        }
        await sleep(pick(400));
        // What each page holds at the kill.
        const held = new Map<TestClient, string[]>();
        for (const c of live()) held.set(c, text(c).match(/s\d+t\d+;/g) ?? []);
        await server.kill();
        await host.failNext("PutFile", 0, 0);
        for (const f of faults) if (f) f.dropAcks = false;
        // Some tabs close while the server is down; some reload (a fresh page with a new client id).
        const reload: number[] = [];
        for (let i = 0; i < clients.length; i++) {
          if (!clients[i] || live().length === 1) continue;
          const r = rand();
          if (r < 0.15) {
            clients[i]!.destroy();
            held.delete(clients[i]!);
            clients[i] = null;
          } else if (r < 0.3) {
            clients[i]!.destroy();
            held.delete(clients[i]!);
            clients[i] = null;
            reload.push(i);
          }
        }
        const dying = rand() < 0.4 ? live()[pick(live().length)] : undefined;
        if (dying) faults[clients.indexOf(dying)]!.dropSeeded = true;
        await server.start({ restoreWindowMs: rand() < 0.7 ? 2500 : 0 });
        for (const i of reload) await open(i);
        if (dying) {
          await sleep(400);
          const f = faults[clients.indexOf(dying)]!;
          f.dropSeeded = false;
          f.cut();
        }
        const cs = live();
        await waitFor(
          () => `convergence: ${cs.map((c) => `${c.client.status.state} ${text(c).length}`).join(" | ")}`,
          () => cs.every((c) => c.client.status.state === "synced" && docsEqual(cs[0]!.client.doc, c.client.doc)),
          40_000,
        );
        const final = text(cs[0]!);
        for (const tok of final.match(/s\d+t\d+;/g) ?? []) expect(count(final, tok), `${tok} once`).toBe(1);
        for (const [c, toks] of held) {
          const kept = toks.filter((t) => !deleted.has(t) && !final.includes(t));
          const notices = c.discarded.filter(Boolean).length;
          const restores = c.joins.filter((j) => j.mode === "restore").length;
          console.log(`STAT seed ${seed} round ${round}: restores ${restores}, notices ${notices}, lost tokens ${kept.length}, epochChanges ${c.joins.filter((j) => j.epochChanged).length}`);
          if (kept.length === 0) continue;
          const copies = c.previous.filter((_, k) => c.discarded[k]).map((d) => JSON.stringify((d as Y.Doc).getText("notes").toString()) + JSON.stringify(d.getXmlFragment("blocks").toJSON()));
          const told = kept.every((t) => copies.some((s) => s.includes(t)));
          expect(told, `seed ${seed}: lost with no notice: ${kept.join(",")} (discarded ${JSON.stringify(c.discarded)})`).toBe(true);
        }
      }
      // Each token of the final document reaches the host file.
      const cs = live();
      const toks = text(cs[0]!).match(/s\d+t\d+;/g) ?? [];
      await waitFor("the host file holds each final token", async () => {
        const h = decode(await host.getFile("f-local.md"));
        return toks.every((t) => h.includes(t));
      }, 30_000).catch(async () => {
        const h = decode(await host.getFile("f-local.md"));
        throw new Error(`seed ${seed}: tokens missing in the host file: ${toks.filter((t) => !h.includes(t)).join(",")}`);
      });
    });
  });
}
