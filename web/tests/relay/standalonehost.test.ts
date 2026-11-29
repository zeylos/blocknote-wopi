import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, randomEdit, serialise } from "../helpers/doc";
import { destroyAllClients, fetchFile, makeClient, waitFor, waitSynced } from "../helpers/relay";
import {
  buildFakeHost,
  buildServer,
  limitedFetch,
  startFakeHost,
  startServer,
  type FakeHostProcess,
  type LaunchedSession,
  type RunningServer,
  type WopiOperation,
} from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const SAVE = { saveIntervalMs: 100, idleFlushMs: 100, closeGraceMs: 100, pollMs: 50 };
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

async function withHostAndServer(fn: (host: FakeHostProcess, server: RunningServer) => Promise<void>): Promise<void> {
  const host = await startFakeHost();
  let server: RunningServer | undefined;
  try {
    server = await startServer({ host, save: SAVE });
    await fn(host, server);
  } catch (err) {
    if (err instanceof Error) err.message += `\n--- server log (tail) ---\n${server?.logs().slice(-2500)}\n--- host log ---\n${host.logs().slice(-1000)}`;
    throw err;
  } finally {
    destroyAllClients();
    await server?.stop();
    await host.stop();
  }
}

// The status of one WOPI call, sent to the host as the editor server sends it.
function wopiCall(session: LaunchedSession, op: WopiOperation, extra: { body?: string } = {}): Promise<Response> {
  const base = `${session.wopiSrc}`;
  const token = `access_token=${session.accessToken}`;
  const post = (path: string, headers: Record<string, string>) =>
    limitedFetch(`${base}${path}?${token}`, { method: "POST", headers, body: extra.body });
  switch (op) {
    case "CheckFileInfo":
      return limitedFetch(`${base}?${token}`);
    case "GetFile":
      return limitedFetch(`${base}/contents?${token}`);
    case "PutFile":
      return post("/contents", { "X-WOPI-Override": "PUT", "X-WOPI-Lock": "probe-lock" });
    case "Lock":
      return post("", { "X-WOPI-Override": "LOCK", "X-WOPI-Lock": "probe-lock" });
    case "RefreshLock":
      return post("", { "X-WOPI-Override": "REFRESH_LOCK", "X-WOPI-Lock": "probe-lock" });
    case "Unlock":
      return post("", { "X-WOPI-Override": "UNLOCK", "X-WOPI-Lock": "probe-lock" });
    default:
      throw new Error(`wopiCall does not send ${op}`);
  }
}

test("T6a. the standalone host keeps the file, the lock, and the token while the editor server is killed and started", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    await host.putFile("f-local.md", SEED_FILE);
    const a = makeClient(s, { pushIntervalMs: 50, serialise: () => serialise(a.client.doc) });
    await waitSynced(a);
    randomEdit(a.client.doc, () => 0.3, "edit");
    await waitFor("PutFile on the host", async () => (await host.fakeState()).putCount === 1);
    const saved = await host.getFile("f-local.md");
    expect(decode(saved)).toContain("edit-");
    const lock = await host.lockValue();
    expect(lock).not.toBe("");
    a.destroy();

    await server.kill();
    expect(server.running()).toBe(false);
    await expect(limitedFetch(`${server.url}/healthz`, {}, 500)).rejects.toThrow();

    expect(decode(await host.getFile("f-local.md"))).toBe(decode(saved));
    expect(await host.lockValue()).toBe(lock);
    expect((await wopiCall(s, "CheckFileInfo")).status).toBe(200);

    await server.start();
    expect(server.running()).toBe(true);
    expect(await fetchFile(s)).toBe(decode(saved));
    const again = await server.launch("carol");
    expect(again.config.fileId).toBe(s.config.fileId);
    const b = makeClient(s);
    await waitSynced(b);
    expect(b.seedsDone).toBe(1);
    expect(a.errors).toEqual([]);

    await server.restart();
    expect((await wopiCall(s, "CheckFileInfo")).status).toBe(200);
  });
});

test("T6b. the status knob answers the status for the next calls of one operation only", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    const operations: WopiOperation[] = ["CheckFileInfo", "GetFile", "PutFile", "Lock", "RefreshLock", "Unlock"];
    for (const [i, status] of [401, 403, 404, 413, 500, 503].entries()) {
      const op = operations[i]!;
      await host.failNext(op, status, 2);
      expect((await wopiCall(s, op)).status).toBe(status);
      expect((await wopiCall(s, op)).status).toBe(status);
      expect((await wopiCall(s, op)).status).not.toBe(status);
    }
    await host.failNext("GetFile", 500, 5, "f-local.md");
    await host.failNext("GetFile", 0, 0, "f-local.md");
    expect((await wopiCall(s, "GetFile")).status).toBe(200);
  });
});

test("T6b. the delay knob slows one operation", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    await host.delay("GetFile", 400);
    const start = Date.now();
    expect((await wopiCall(s, "GetFile")).status).toBe(200);
    expect(Date.now() - start).toBeGreaterThanOrEqual(380);
    const fast = Date.now();
    expect((await wopiCall(s, "CheckFileInfo")).status).toBe(200);
    expect(Date.now() - fast).toBeLessThan(300);
    await host.delay("GetFile", 0);
  });
});

test("T6b. the lock knobs set a foreign lock and expire the lock", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    expect((await wopiCall(s, "Lock")).status).toBe(200);
    expect(await host.lockValue()).toBe("probe-lock");
    await host.foreignLock();
    expect(await host.lockValue()).toBe("foreign-editor-lock");
    expect((await wopiCall(s, "RefreshLock")).status).toBe(409);
    await host.expireLock();
    expect(await host.lockValue()).toBe("");
    expect((await wopiCall(s, "RefreshLock")).status).toBe(409);
    expect((await wopiCall(s, "Lock")).status).toBe(200);
  });
});

test("T6b. a change from outside moves the version, and the counters count each call", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    await host.resetCalls();
    const first = await host.putFile("f-local.md", "# one\n");
    const second = await host.putFile("f-local.md", "# two\n");
    expect(second.version).not.toBe(first.version);
    expect(decode(await host.getFile("f-local.md"))).toBe("# two\n");
    await wopiCall(s, "CheckFileInfo");
    await wopiCall(s, "GetFile");
    await wopiCall(s, "GetFile");
    await host.failNext("PutFile", 503);
    await wopiCall(s, "PutFile", { body: "x" });
    const calls = await host.calls("f-local.md");
    expect(calls).toMatchObject({ CheckFileInfo: 1, GetFile: 2, PutFile: 1, Lock: 0 });
    await host.resetCalls();
    expect((await host.calls()).GetFile).toBe(0);
  });
});

test("T6b. the can-write knob is the trash case: reads answer 200 and each write answers 401", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    await host.setCanWrite(false, { reported: true });
    expect((await wopiCall(s, "CheckFileInfo")).status).toBe(200);
    expect(((await (await wopiCall(s, "CheckFileInfo")).json()) as { UserCanWrite: boolean }).UserCanWrite).toBe(true);
    expect((await wopiCall(s, "GetFile")).status).toBe(200);
    for (const op of ["Lock", "RefreshLock", "Unlock", "PutFile"] as const) {
      expect((await wopiCall(s, op)).status).toBe(401);
    }
    await host.setCanWrite(false);
    expect((await server.launch("alice")).config.canWrite).toBe(false);
    await host.setCanWrite(true);
    expect((await server.launch("alice")).config.canWrite).toBe(true);
  });
});

test("T6b. the token knobs make each call with the token answer 403", async () => {
  await withHostAndServer(async (host, server) => {
    const s = await server.launch("alice");
    const other = await server.launch("carol");
    await host.expireToken(s.accessToken);
    expect((await wopiCall(s, "CheckFileInfo")).status).toBe(403);
    expect((await wopiCall(s, "GetFile")).status).toBe(403);
    expect((await wopiCall(other, "CheckFileInfo")).status).toBe(200);
    await expect(server.launch("alice", { file: "f-local.md" })).resolves.toBeDefined();
    await host.expireAllTokens();
    expect((await wopiCall(other, "CheckFileInfo")).status).toBe(403);
    await host.reset();
    expect((await wopiCall(other, "CheckFileInfo")).status).toBe(200);
  });
});

test("T6b. a status on CheckFileInfo fails the launch", async () => {
  await withHostAndServer(async (host, server) => {
    await host.failNext("CheckFileInfo", 503);
    await expect(server.launch("alice")).rejects.toThrow(/\/launch answered/);
    await expect(server.launch("alice")).resolves.toBeDefined();
  });
});
