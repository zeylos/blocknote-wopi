import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, notes, randomEdit, serialise } from "../helpers/doc";
import {
  destroyAllClients,
  fetchFile,
  forceReseed,
  makeClient,
  waitFor,
  waitSynced,
  withServer,
} from "../helpers/relay";
import { buildServer, limitedFetch } from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

test("8. after an edit the syncer pushes and the host gets PutFile with the pushed bytes", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    const base = (await server.fakeState()).putCount as number;

    let lastBytes: Uint8Array = new Uint8Array();
    const a = makeClient(s, {
      pushIntervalMs: 50,
      serialise: () => (lastBytes = serialise(a.client.doc)),
    });
    await waitSynced(a);
    await waitFor("the first push of the syncer", () => a.pushes.length >= 1);
    expect(a.pushes[0]).toMatchObject({ result: "not-stored", status: 202 });
    expect((await server.fakeState()).putCount).toBe(base);

    randomEdit(a.client.doc, () => 0.3, "edit");
    await waitFor("a stored push", () => a.pushes.some((p) => p.result === "stored"));
    await waitFor("PutFile on the host", async () => (await server.fakeState()).putCount === base + 1);
    const host = await server.hostContent(s);
    expect(decode(host)).toBe(decode(lastBytes));
    expect(decode(host)).toContain("edit-");

    // A second edit goes to the room store at once. The host save follows its own schedule.
    notes(a.client.doc).insert(0, "SECOND ");
    await waitFor("the second push", () => a.pushes.filter((p) => p.result === "stored").length >= 2);
    expect(await fetchFile(s)).toBe(decode(lastBytes));
    expect(a.errors).toEqual([]);
  });
});

test("8b. no edit, no write: a file that a user only reads keeps its bytes on the host", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const bobSession = await server.launch("bob");
    await server.setHostContent(s, SEED_FILE);
    const base = (await server.fakeState()).putCount as number;
    const before = await server.hostContent(s);

    const a = makeClient(s, { pushIntervalMs: 20, serialise: () => new TextEncoder().encode("REWRITTEN BY THE CODEC") });
    await waitSynced(a);
    const reader = makeClient(bobSession);
    await waitSynced(reader);
    for (let i = 0; i < 3; i++) {
      expect(await a.client.pushNow("manual")).toBe("not-stored");
    }
    expect(a.pushes.every((p) => p.result === "not-stored")).toBe(true);
    expect((await server.relayInfo())?.edited).toBe(false);
    expect(await fetchFile(s)).toBe(SEED_FILE);

    // Now an edit: the same push is stored, and the host holds the bytes of the edit only.
    notes(a.client.doc).insert(0, "E ");
    await waitFor("stored", () => a.pushes.some((p) => p.result === "stored"));
    await waitFor("PutFile", async () => (await server.fakeState()).putCount === base + 1);
    expect(decode(await server.hostContent(s))).toBe("REWRITTEN BY THE CODEC");
    expect(decode(before)).toBe(SEED_FILE);
  });
});

test("8c. an unedited joiner that becomes the syncer pushes at the role, and the relay decides", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    await server.setHostContent(sa, SEED_FILE);
    const base = (await server.fakeState()).putCount as number;
    const a = makeClient(sa, { pushIntervalMs: 50 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const b = makeClient(sb, { pushIntervalMs: 50 });
    await waitSynced(b);

    // a edits, then dies before a push. The edit lives in the relay. b takes the role and pushes.
    notes(a.client.doc).insert(0, "LAST-WORDS ");
    await waitFor("b has the edit", () => notes(b.client.doc).toString().includes("LAST-WORDS"));
    a.destroy();
    await waitFor("b is the syncer", () => b.client.status.syncer);
    await waitFor("b pushed the edit of a", () => b.pushes.some((p) => p.result === "stored"));
    await waitFor("PutFile", async () => (await server.fakeState()).putCount === base + 1);
    expect(decode(await server.hostContent(sa))).toContain("LAST-WORDS");
  });
});

test("8d. a 409 for an old epoch, and the client stops pushing until RESET", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    await server.setHostContent(s, SEED_FILE);
    let calls = 0;
    let forceConflict = false;
    const a = makeClient(s, {
      pushIntervalMs: 30,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        if (forceConflict) return new Response(null, { status: 409 });
        return fetch(input, init);
      }) as typeof fetch,
    });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    await waitFor("first push", () => a.pushes.length >= 1);

    const epoch = a.client.status.epoch;
    const put = (e: string) =>
      limitedFetch(`${s.fileUrl}?room=${s.config.fileId}&epoch=${e}&pos=0&n=1`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${s.config.sessionToken}` },
        body: "x",
      });
    expect((await put("0".repeat(32))).status).toBe(409);
    expect((await put("zz")).status).toBe(400);

    forceConflict = true;
    notes(a.client.doc).insert(0, "X ");
    await waitFor("stale push", () => a.pushes.some((p) => p.result === "stale"));
    expect(a.client.status.pushBlocked).toBe(true);
    const callsAtBlock = calls;
    expect(await a.client.pushNow()).toBe("skipped");
    notes(a.client.doc).insert(0, "Y ");
    expect(await a.client.pushNow()).toBe("skipped");
    expect(calls).toBe(callsAtBlock);

    // A real RESET lifts the stop. The edit is in the history, so the direct PUT is stored.
    forceConflict = false;
    await server.takeForeignLock(s);
    expect((await put(epoch)).status).toBe(204);
    await waitFor("conflict", () => a.events.some((e) => e.name === "conflict-state" && e.payload.inConflict));
    await limitedFetch(`${s.fileUrl}/conflict/resolve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.config.sessionToken}` },
      body: JSON.stringify({ overwrite: false }),
    });
    await waitFor("new epoch", () => a.client.status.epoch !== epoch && a.client.status.state === "synced");
    expect(a.client.status.pushBlocked).toBe(false);
    expect((await put(epoch)).status).toBe(409);
    notes(a.client.doc).insert(0, "Z ");
    await waitFor("push works again", () => a.pushes.some((p) => p.result === "stored"));
  });
});

test("8e. a reseed through the conflict path leaves no old edit flag", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const a = makeClient(s, { pushIntervalMs: 30 });
    await waitSynced(a);
    await waitFor("a is the syncer", () => a.client.status.syncer);
    const pushesBefore = a.pushes.length;
    await forceReseed(server, a);
    await waitSynced(a);
    await waitFor("the new history is unedited", async () => (await server.relayInfo())?.edited === false);
    // The role push of the new history: the relay stores nothing for a history with no edit.
    await waitFor("a push of the new history", () => a.pushes.slice(pushesBefore).some((p) => p.result === "not-stored"));
    expect((await server.relayInfo())?.edited).toBe(false);
  });
});
