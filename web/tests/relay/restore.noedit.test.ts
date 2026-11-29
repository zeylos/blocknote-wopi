import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE } from "../helpers/doc";
import { append, decode, netSwitch, waitAllAcked, waitEqual, withCrashEnv } from "../helpers/crash";
import { destroyAllClients, makeClient, waitFor, waitSynced } from "../helpers/relay";
import { buildFakeHost, buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

// Users leave (a laptop sleeps); the Manager writes their last push at its final save; they come back with no new
// edit. Rule 3b restores them with unsaved = 1, because they never got the event of that save. The Manager must not
// write the same bytes again.
test("pages that come back after the final save of their room, with no new edit, cause no write", async () => {
  const save = { saveIntervalMs: 60_000, idleFlushMs: 60_000, closeGraceMs: 200, pollMs: 50 };
  await withCrashEnv({ save, relay: { emptyRoomTTLMs: 300 } }, async ({ host, server }) => {
    await host.putFile("f-local.md", SEED_FILE);
    const netA = netSwitch();
    const netB = netSwitch();
    const quiet = { pushIntervalMs: 600_000 };
    const a = makeClient(await server.launch("alice"), { WebSocket: netA.WebSocket, ...quiet });
    await waitSynced(a);
    const b = makeClient(await server.launch("carol"), { WebSocket: netB.WebSocket, ...quiet });
    await waitSynced(b);
    append(a, "A1;");
    await waitAllAcked([a]);
    await waitFor("the first push", async () => (await a.client.pushNow()) === "stored");
    await waitFor("the first save", async () => decode(await host.getFile("f-local.md")).includes("A1;"));
    await waitFor("both clients know the save", () => !a.client.hasUnsavedContent() && !b.client.hasUnsavedContent());
    append(a, "A2;");
    await waitAllAcked([a]);
    await waitFor("the second push", async () => (await a.client.pushNow()) === "stored");
    await waitEqual([a, b]);

    netA.offline = netB.offline = true;
    netA.cut();
    netB.cut();
    await waitFor("the room ended", async () => (await server.relayInfo()) === null);
    const saved = await host.getFile("f-local.md");
    expect(decode(saved)).toContain("A2;");
    const putsAfterFinalSave = (await host.fakeState()).putCount;

    netA.offline = netB.offline = false;
    await waitSynced(a);
    await waitSynced(b);
    await waitEqual([a, b]);
    expect(a.docs).toHaveLength(0);
    // The pages leave again with no edit; the Manager closes the room.
    await new Promise((r) => setTimeout(r, 500));
    netA.offline = netB.offline = true;
    netA.cut();
    netB.cut();
    await waitFor("the room ended again", async () => (await server.relayInfo()) === null);
    await new Promise((r) => setTimeout(r, 500));
    const st = await host.fakeState();
    console.log(`PutFile count: ${putsAfterFinalSave} after the final save, ${st.putCount} after a return with no edit; same bytes: ${decode(await host.getFile("f-local.md")) === decode(saved)}`);
    expect(st.putCount, "no edit, no write").toBe(putsAfterFinalSave);
  });
});
