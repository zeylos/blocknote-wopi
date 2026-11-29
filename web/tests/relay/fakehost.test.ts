import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { destroyAllClients, makeClient, waitSynced, withServer } from "../helpers/relay";
import { buildServer, fakeFileId, limitedFetch } from "../helpers/server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
beforeAll(() => buildServer());
afterEach(() => destroyAllClients());

const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("the fake host launches any file with an editor, and a new file starts empty", async () => {
  await withServer({}, async (server) => {
    const cfg = await server.pageConfig("alice", "plan.docs");
    expect(cfg).toMatchObject({ fileId: "plan-docs", fileName: "plan.docs", editor: "docs", canWrite: true });
    expect(cfg.sessionToken).not.toBe("");
    expect(fakeFileId("plan.docs")).toBe(cfg.fileId);
    expect(await server.fakeState("plan.docs")).toMatchObject({ size: 0, putCount: 0 });

    const dflt = await server.pageConfig("bob");
    expect(dflt).toMatchObject({ fileId: "f-local", fileName: "f-local.md", editor: "md", canWrite: false });
    expect(server.launchUrl("carol", "a b.md")).toContain("file=a%20b.md");
  });
});

test("alice and carol write, bob reads", async () => {
  await withServer({}, async (server) => {
    const [a, c, b] = await Promise.all([server.pageConfig("alice"), server.pageConfig("carol"), server.pageConfig("bob")]);
    expect([a.canWrite, c.canWrite, b.canWrite]).toEqual([true, true, false]);
    expect(new Set([a.userId, c.userId, b.userId]).size).toBe(3);
  });
});

test("a file with a name or an extension that is not safe is refused", async () => {
  await withServer({}, async (server) => {
    for (const name of ["../x.md", "a.pdf", "noext", "a b.md"]) {
      expect((await limitedFetch(server.launchUrl("alice", name))).status).toBe(400);
      expect((await limitedFetch(`${server.url}/fakewopi/_file?file=${encodeURIComponent(name)}`)).status).toBe(400);
    }
    await expect(server.getFile("missing.md")).rejects.toThrow(/404/);
  });
});

test("putFile and getFile set and read the bytes, and the version follows a change of another application", async () => {
  await withServer({}, async (server) => {
    const first = await server.putFile("doc.md", "# one\n");
    expect(first).toMatchObject({ size: 6, putCount: 0 });
    expect(text(await server.getFile("doc.md"))).toBe("# one\n");

    const session = await server.launch("alice", { file: "doc.md" });
    expect(text(await server.hostContent(session))).toBe("# one\n");

    const second = await server.putFile("doc.md", "# two\n");
    expect(second.version).not.toBe(first.version);
    expect(second.hash).not.toBe(first.hash);
    expect(await server.fakeState("doc.md")).toEqual(second);
    expect(text(await server.hostContent(session))).toBe("# two\n");
    expect((await server.fakeState()).size).toBe(0);
  });
});

test("two files are two rooms with their own editor", async () => {
  await withServer({}, async (server) => {
    const [a, b] = await Promise.all([server.launch("alice", { file: "one.md" }), server.launch("carol", { file: "two.txt" })]);
    const ca = makeClient(a);
    const cb = makeClient(b);
    await waitSynced(ca);
    await waitSynced(cb);
    expect(await server.relayInfo("one-md")).toMatchObject({ editor: "md" });
    expect(await server.relayInfo("two-txt")).toMatchObject({ editor: "txt" });
  });
});
