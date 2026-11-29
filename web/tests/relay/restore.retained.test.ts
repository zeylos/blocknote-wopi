import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import { append, decode, text, waitAllAcked, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitRelay, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

// An epoch seeded from the retained document of the Manager rests on the host version that the Manager knows. The relay
// sends it as a host-version event with saved false, so the pages claim it. A crash before the first save of that epoch
// must keep the edits, or the page must show a notice with a copy.
test("a crash before the first save of an epoch seeded from the retained document keeps the edits or tells the user", async () => {
  await withCrashEnv({ relay: { emptyRoomTTLMs: 300 } }, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const PUSH = { pushIntervalMs: 50 };
    const a = makeClient(await server.launch("alice"), PUSH);
    await waitSynced(a);
    append(a, "A1;");
    await waitFor("save of A1", async () => decode(await host.getFile("f-local.md")).includes("A1;"));

    await host.failNext("PutFile", 503, 1000);
    append(a, "A2;");
    await waitAllAcked([a]);
    await waitFor("the server stores the push of A2", () => a.pushes.some((p) => p.result === "stored") && !a.client.status.unsaved);
    a.destroy();
    await waitFor("the relay room ended", async () => (await server.relayInfo()) === null, 20_000);

    const b = makeClient(await server.launch("carol"), PUSH);
    await waitSynced(b);
    expect(text(b), "the seed came from the retained document").toContain("A2;");
    append(b, "B3;");
    await waitAllAcked([b]);
    await waitFor("the server stores the push of B3", () => !b.client.status.unsaved && b.pushes.some((p) => p.result === "stored"));
    console.log(`b: hostVersion "${b.client.hostVersion()}", unsaved label ${b.client.status.unsaved}`);

    await server.kill();
    await host.failNext("PutFile", 0, 0);
    await server.start({ restoreWindowMs: 1500 });
    await waitSynced(b);
    await waitRelay(server, "live room", (i) => i.state === "live");
    const host1 = decode(await host.getFile("f-local.md"));
    console.log(`b now: ${text(b)}; doc events ${b.docs.length}, discarded ${JSON.stringify(b.discarded)}; host: ${host1}`);
    const kept = text(b).includes("B3;") && text(b).includes("A2;");
    const told = b.discarded.includes(true);
    expect(kept || told, "the edits A2 and B3 are either kept or shown as an unsaved copy").toBe(true);
  });
});
