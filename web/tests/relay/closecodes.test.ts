import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { destroyAllClients, makeClient, rawConnect, waitFor, waitState, waitSynced, withServer } from "../helpers/relay";
import { buildServer } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

test("10a. an invalid token: 4401, open again from the host, no reconnect", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const c = makeClient(s, { token: "not-a-token" });
    await waitState(c, "closed");
    expect(c.closes).toEqual([4401]);
    expect(c.client.status.reason).toMatchObject({ code: 4401, action: "reopen-from-host" });
    expect(c.states).not.toContain("reconnecting");
    expect(c.client.status.editable).toBe(false);
  });
});

test("10b. a token that expires during the session: 4401 from the server, then closed", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice", { ttlMs: 2500 });
    const c = makeClient(s);
    await waitSynced(c);
    await waitState(c, "closed");
    expect(c.closes).toEqual([4401]);
    expect(c.client.status.reason?.action).toBe("reopen-from-host");
    expect(c.states.at(-1)).toBe("closed");
  });
});

test("10c. an unknown editor: 4409, load the page again", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const c = makeClient(s, { editor: "plaintext" });
    await waitState(c, "closed");
    expect(c.client.status.reason).toMatchObject({ code: 4409, action: "reload-page" });
  });
});

test("10d. a schema that is too old: 4426, load the page again", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const c = makeClient(s, { schema: 0 });
    await waitState(c, "closed");
    expect(c.client.status.reason).toMatchObject({ code: 4426, action: "reload-page" });

    const raw = await rawConnect(s);
    raw.join(s, { schema: 99 });
    expect(await raw.waitClose()).toBe(4426);
  });
});

test("10e. a client of a newer protocol version: 4426", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const raw = await rawConnect(s);
    raw.send({
      type: "join",
      version: 2,
      token: s.config.sessionToken,
      editor: "md",
      schema: 1,
      epoch: "",
      instance: "",
      next: 0,
      hostVersion: "",
      unsaved: false,
      counter: 1,
    });
    expect(await raw.waitClose()).toBe(4426);
  });
});

test("10f. an editor that differs from the editor of the room is refused with 4409, and the first client stays synced", async () => {
  await withServer({}, async (server) => {
    const [sa, sb] = await Promise.all([server.launch("alice"), server.launch("alice")]);
    const a = makeClient(sa, { editor: "md" });
    await waitSynced(a);
    const b = makeClient(sb, { editor: "txt" });
    await waitState(b, "closed");
    expect(b.client.status.reason).toMatchObject({ code: 4409, action: "reload-page" });
    expect(a.client.status.state).toBe("synced");
  });
});

test("10f2. the editor of the file names the editor of the room: a JOIN with another editor gets 4409, and the first writer cannot choose", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice", { file: "notes.txt" });
    expect(s.config).toMatchObject({ fileName: "notes.txt", editor: "txt", fileId: "notes-txt" });

    const wrong = makeClient(s, { editor: "md" });
    await waitState(wrong, "closed");
    expect(wrong.closes).toEqual([4409]);
    expect(wrong.client.status.reason).toMatchObject({ code: 4409, action: "reload-page" });
    expect(await server.relayInfo("notes-txt")).toBeNull();

    const raw = await rawConnect(s);
    raw.join(s, { editor: "docs" });
    expect(await raw.waitClose()).toBe(4409);

    const right = makeClient(s);
    await waitSynced(right);
    expect(await server.relayInfo("notes-txt")).toMatchObject({ editor: "txt", schema: 1 });

    const reader = await server.launch("bob", { file: "notes.txt" });
    const wrongReader = makeClient(reader, { editor: "md" });
    await waitState(wrongReader, "closed");
    expect(wrongReader.closes).toEqual([4409]);
  });
});

test("10g. a room that is full: 1013, connect again with a delay, and the client joins when a place is free", async () => {
  await withServer({ relay: { maxConnsPerRoom: 2 } }, async (server) => {
    const sessions = await Promise.all([1, 2, 3].map(() => server.launch("alice")));
    const a = makeClient(sessions[0]!);
    await waitSynced(a);
    const b = makeClient(sessions[1]!);
    await waitSynced(b);
    const c = makeClient(sessions[2]!);
    await waitFor("c was refused with 1013", () => c.closes.includes(1013));
    expect(c.client.status.reason).toMatchObject({ code: 1013, action: "reconnect-delayed" });
    b.destroy();
    await waitSynced(c);
    expect(c.client.status.reason).toMatchObject({ code: 1013 });
  });
});

test("10h. a text message is a protocol error: 4400", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const raw = await rawConnect(s);
    raw.ws.send("hello");
    expect(await raw.waitClose()).toBe(4400);
  });
});

test("10i. no JOIN in AuthTimeout: 4408", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const raw = await rawConnect(s);
    expect(await raw.waitClose()).toBe(4408);
  });
}, 30_000);

test("10j. the server stops: 4410, and the client goes to reconnecting", async () => {
  await withServer({}, async (server) => {
    const s = await server.launch("alice");
    const c = makeClient(s);
    await waitSynced(c);
    await server.stop();
    await waitFor("the close", () => c.closes.length > 0);
    expect([4410, 1006]).toContain(c.closes[0]);
    await waitState(c, "reconnecting");
    expect(c.client.status.reason?.action).toBe("reconnect");
    c.destroy();
  });
});
