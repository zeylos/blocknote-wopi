import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { SEED_FILE, randomEdit, serialise } from "../helpers/doc";
import { destroyAllClients, makeClient, waitFor, waitSynced } from "../helpers/relay";
import {
  buildFakeHost,
  buildServer,
  fakeHostClient,
  limitedFetch,
  startServer,
  type LaunchedSession,
  type RunningServer,
} from "../helpers/server";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
beforeAll(async () => {
  await Promise.all([buildServer(), buildFakeHost()]);
});
afterEach(() => destroyAllClients());

const SAVE = { saveIntervalMs: 100, idleFlushMs: 100, closeGraceMs: 100, pollMs: 50 };
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

const freePort = (): Promise<number> =>
  new Promise((res, rej) => {
    const srv = createNetServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => res(port));
    });
  });

// The name of a WOPI call as the host counts it, with the user of its access token.
function callName(method: string, path: string, query: URLSearchParams, headers: Record<string, string | string[] | undefined>, who: (token: string) => string): string | null {
  const tail = path.split("/fakewopi/files/")[1]?.split("/").slice(1).join("/");
  if (!path.includes("/fakewopi/files/") || tail === undefined) return null;
  const override = String(headers["x-wopi-override"] ?? "");
  let op: string | null = null;
  if (method === "GET") op = tail === "" ? "CheckFileInfo" : tail === "contents" ? "GetFile" : null;
  else if (tail === "contents" && override === "PUT") op = "PutFile";
  else if (tail === "") op = override === "LOCK" ? (headers["x-wopi-oldlock"] ? "UnlockAndRelock" : "Lock") : override === "REFRESH_LOCK" ? "RefreshLock" : override === "UNLOCK" ? "Unlock" : null;
  return op === null ? null : `${op}:${who(query.get("access_token") ?? "")}`;
}

interface Recorded {
  calls: string[];
  host: ReturnType<typeof fakeHostClient>;
  stop(): Promise<void>;
}

// The fake host behind a proxy that records the order of the WOPI calls. The WOPISrc of a launch names the proxy.
async function startRecordedHost(who: (token: string) => string): Promise<Recorded> {
  const [hostPort, proxyPort] = [await freePort(), await freePort()];
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const hostProc: ChildProcess = spawn(await buildFakeHost(), ["-listen", `127.0.0.1:${hostPort}`, "-public-url", proxyUrl], { stdio: "ignore" });
  const calls: string[] = [];
  const proxy: Server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", proxyUrl);
    const name = callName(req.method ?? "GET", url.pathname, url.searchParams, req.headers, who);
    if (name) calls.push(name);
    const up = httpRequest({ host: "127.0.0.1", port: hostPort, path: req.url, method: req.method, headers: req.headers }, (back) => {
      res.writeHead(back.statusCode ?? 502, back.headers);
      back.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    req.pipe(up);
  });
  await new Promise<void>((r) => proxy.listen(proxyPort, "127.0.0.1", r));
  await waitFor("the fake host", async () => (await fetch(`http://127.0.0.1:${hostPort}/healthz`).catch(() => null))?.ok === true);
  return {
    calls,
    host: fakeHostClient(proxyUrl),
    stop: async () => {
      proxy.closeAllConnections();
      await new Promise((r) => proxy.close(r));
      hostProc.kill("SIGTERM");
    },
  };
}

async function withRecorded(fn: (r: Recorded, server: RunningServer, who: Map<string, string>) => Promise<void>): Promise<void> {
  const tokens = new Map<string, string>();
  const recorded = await startRecordedHost((token) => tokens.get(token) ?? "other");
  let server: RunningServer | undefined;
  try {
    server = await startServer({ host: recorded.host, save: SAVE });
    await fn(recorded, server, tokens);
  } catch (err) {
    if (err instanceof Error) err.message += `\n--- server log (tail) ---\n${server?.logs().slice(-2000)}\ncalls: ${recorded.calls.join(" ")}`;
    throw err;
  } finally {
    destroyAllClients();
    await server?.stop();
    await recorded.stop();
  }
}

async function launchAs(server: RunningServer, tokens: Map<string, string>, user: "alice" | "carol"): Promise<LaunchedSession> {
  const session = await server.launch(user);
  tokens.set(session.accessToken, user);
  return session;
}

const conflictState = async (s: LaunchedSession) =>
  (await (await limitedFetch(`${s.fileUrl}/conflict`, { headers: { Authorization: `Bearer ${s.config.sessionToken}` } })).json()) as { inConflict: boolean; saveStalled: boolean; reason: string };

const resolve = (s: LaunchedSession, overwrite: boolean) =>
  limitedFetch(`${s.fileUrl}/conflict/resolve`, {
    method: "POST",
    headers: { Authorization: `Bearer ${s.config.sessionToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ overwrite }),
  });

const take = (calls: string[]) => calls.splice(0, calls.length);

test("a change from outside: one check, no lock, no write; keep checks that the host has the version that the user saw, locks, and writes once", async () => {
  await withRecorded(async ({ calls, host }, server, tokens) => {
    const s = await launchAs(server, tokens, "alice");
    await host.putFile("f-local.md", SEED_FILE);
    const a = makeClient(s, { pushIntervalMs: 50, serialise: () => serialise(a.client.doc) });
    await waitSynced(a);
    take(calls);
    randomEdit(a.client.doc, () => 0.3, "one");
    await waitFor("the first PutFile", async () => (await host.fakeState()).putCount === 1);
    expect(take(calls)).toEqual(["CheckFileInfo:alice", "Lock:alice", "PutFile:alice"]);

    await host.putFile("f-local.md", "# outside\n");
    take(calls);
    randomEdit(a.client.doc, () => 0.3, "two");
    await waitFor("the conflict", async () => (await conflictState(s)).reason === "host-changed");
    await new Promise((r) => setTimeout(r, 400));
    expect(take(calls)).toEqual(["CheckFileInfo:alice"]);
    expect(decode(await host.getFile("f-local.md"))).toBe("# outside\n");

    expect((await resolve(s, true)).status).toBe(204);
    await waitFor("the write after keep", async () => decode(await host.getFile("f-local.md")).includes("two-300"));
    expect(take(calls)).toEqual(["CheckFileInfo:alice", "Lock:alice", "PutFile:alice"]);
    expect(await conflictState(s)).toMatchObject({ inConflict: false, reason: "" });
  });
});

test("a token that expired: the save ends at the first call, and the token of a second user writes the edits of both", async () => {
  await withRecorded(async ({ calls, host }, server, tokens) => {
    const s = await launchAs(server, tokens, "alice");
    await host.putFile("f-local.md", SEED_FILE);
    const a = makeClient(s, { pushIntervalMs: 50, serialise: () => serialise(a.client.doc) });
    await waitSynced(a);
    await host.expireToken(s.accessToken);
    take(calls);
    randomEdit(a.client.doc, () => 0.3, "alice");
    await waitFor("access-lost", async () => (await conflictState(s)).reason === "access-lost");
    expect(new Set(take(calls))).toEqual(new Set(["CheckFileInfo:alice"]));
    expect((await host.fakeState()).putCount).toBe(0);

    const c = await launchAs(server, tokens, "carol");
    const b = makeClient(c, { pushIntervalMs: 50, serialise: () => serialise(b.client.doc) });
    await waitSynced(b);
    take(calls);
    randomEdit(b.client.doc, () => 0, "carol");
    await waitFor("the edits of both on the host", async () => decode(await host.getFile("f-local.md")).includes("carol block"));
    const sent = take(calls);
    expect(sent.slice(0, 3)).toEqual(["CheckFileInfo:carol", "Lock:carol", "PutFile:carol"]);
    expect(sent.filter((call) => !call.endsWith(":carol"))).toEqual([]);
    expect(decode(await host.getFile("f-local.md"))).toContain("alice-300");
    await waitFor("the end of the stall", async () => (await conflictState(s)).reason === "");
  });
});
