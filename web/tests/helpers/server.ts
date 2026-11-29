import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const webDist = join(repoRoot, "web", "dist");
const binDir = join(tmpdir(), `blocknote-wopi-bin-${process.pid}`);
process.on("exit", () => rmSync(binDir, { recursive: true, force: true }));

// Shortens limits of the relay. The server reads them only in fake host mode.
export interface RelayTuning {
  compactEntries?: number;
  compactBytes?: number;
  maxFrameBytes?: number;
  emptyRoomTTLMs?: number;
  seedTimeoutMs?: number;
  snapshotTimeoutMs?: number;
  maxConnsPerRoom?: number;
  restoreRefusedWaitMs?: number;
}

// Shortens the save schedule of the server. The server reads it only in fake host mode.
export interface SaveTuning {
  saveIntervalMs?: number;
  idleFlushMs?: number;
  closeGraceMs?: number;
  pollMs?: number;
}

// The users of the fake host: alice and carol write, bob reads.
export type FakeUser = "alice" | "bob" | "carol";

// The configuration that /launch injects into the page.
export interface PageConfig {
  fileId: string;
  fileName: string;
  editor: string;
  userId: string;
  userName: string;
  canWrite: boolean;
  sessionToken: string;
  apiBase: string;
  wsPath: string;
}

export interface FakeFileState {
  size: number;
  version: string;
  putCount: number;
  // Hex SHA-256 of the bytes.
  hash: string;
}

// The file id that the fake host derives from a file name: the dot becomes a dash. f-local.md keeps f-local.
export function fakeFileId(name: string): string {
  return name === "f-local.md" ? "f-local" : name.replace(".", "-");
}

export interface LaunchedSession {
  user: string;
  config: PageConfig;
  // The WOPI access token and the WOPISrc of the launch.
  accessToken: string;
  wopiSrc: string;
  // ws://host/ws?room=<fileId>
  wsUrl: string;
  // http://host/api/file
  fileUrl: string;
}

export interface RelayRoomInfo {
  instance: string;
  gen: number;
  epoch: string;
  state: "solo" | "waiting" | "live";
  head: number;
  floor: number;
  entries: number;
  bytes: number;
  editor: string;
  schema: number;
  syncer: string;
  seeder: string;
  conns: number;
  writers: number;
  readers: number;
  clientErrors: number;
  snapshotting: boolean;
  edited: boolean;
  // The log position of the stored file of this history.
  stored: number;
}

// The WOPI operations that the knobs of the fake host name.
export type WopiOperation =
  | "CheckFileInfo"
  | "GetFile"
  | "PutFile"
  | "Lock"
  | "UnlockAndRelock"
  | "RefreshLock"
  | "Unlock"
  | "GetLock";

// The statuses that a test makes the host answer. The host accepts each status from 400 to 599.
export type InjectedStatus = 401 | 403 | 404 | 413 | 500 | 503;

export type CallCounts = Record<WopiOperation, number>;

// The test endpoints of the fake host. The in-process host of the editor and the standalone host have them both.
// A knob that takes `file` names a file as a launch does (default f-local.md); with no `file` it acts on each file.
export interface FakeHostClient {
  // The address of the host.
  url: string;
  // PUT /fakewopi/_file: sets the bytes of a fake file, as another application would. The version changes.
  putFile(name: string, bytes: string | Uint8Array): Promise<FakeFileState>;
  // GET /fakewopi/_file: the bytes of a fake file. It throws for a file that does not exist.
  getFile(name: string): Promise<Uint8Array>;
  // GET /fakewopi/_state: size, version, PutFile count, and hash of a fake file (default f-local.md).
  fakeState(name?: string): Promise<FakeFileState>;
  // The next `count` calls of the operation answer `status` and change nothing. A count of 0 removes the rule.
  failNext(op: WopiOperation, status: InjectedStatus | number, count?: number, file?: string): Promise<void>;
  // Each call of the operation waits `ms` before it runs. 0 removes the delay.
  delay(op: WopiOperation, ms: number, file?: string): Promise<void>;
  // Another editor takes the WOPI lock of the file. It replaces the lock of the server.
  foreignLock(file?: string, value?: string): Promise<void>;
  // The lock value of the file: "" when it has no lock.
  lockValue(file?: string): Promise<string>;
  // The lock of the file expires now.
  expireLock(file?: string): Promise<void>;
  // false: each write call answers 401, and CheckFileInfo says UserCanWrite false.
  // With `reported: true` CheckFileInfo keeps UserCanWrite true (the file in the trash of its owner).
  setCanWrite(canWrite: boolean, opts?: { file?: string; reported?: boolean }): Promise<void>;
  // Each call with this WOPI access token answers 403.
  expireToken(accessToken: string): Promise<void>;
  // The same for each token that a launch gave until now.
  expireAllTokens(): Promise<void>;
  // The count of calls that arrived for each operation, also the failed ones.
  calls(file?: string): Promise<CallCounts>;
  resetCalls(file?: string): Promise<void>;
  // Removes each knob and each counter. The files and the tokens stay.
  reset(): Promise<void>;
}

export interface StartOptions {
  // Shorten relay limits (see RelayTuning).
  relay?: RelayTuning;
  // Shorten the save schedule of the room manager (see SaveTuning).
  save?: SaveTuning;
  // Embed the built frontend (go build -tags webdist). Needs web/dist.
  webdist?: boolean;
  // Use this binary and skip the build. BLOCKNOTE_WOPI_BIN does the same.
  binary?: string;
  // Extra environment variables for the server process.
  env?: Record<string, string>;
  // Use this standalone fake host (see startFakeHost) in place of the host in the server process.
  host?: FakeHostClient;
  // The file of the peer list (see BLOCKNOTE_WOPI_FAKE_PEERS) and the poll interval of the server (default 100 ms).
  peersFile?: string;
  peersPollMs?: number;
  // BLOCKNOTE_WOPI_RESTORE_WINDOW. The default is 0: a first open of a file does not wait for a restore.
  restoreWindowMs?: number;
  startTimeoutMs?: number;
}

export interface PeersInfo {
  enabled: boolean;
  self: string;
  peers: string[];
}

export interface RunningServer {
  url: string;
  dataDir: string;
  // The knobs of the host that this server uses: the standalone host, or the host in the server process.
  host: FakeHostClient;
  // Page that posts the launch form to /launch. file defaults to f-local.md; the file starts empty if it is new.
  launchUrl(user?: FakeUser, file?: string): string;
  // Runs the launch like a WOPI host: it returns a session token. ttlMs sets the lifetime of the token.
  launch(user?: FakeUser, opts?: { ttlMs?: number; file?: string }): Promise<LaunchedSession>;
  // The configuration that /launch injects, with the session token, with no browser.
  pageConfig(user?: FakeUser, file?: string): Promise<PageConfig>;
  // PUT /fakewopi/_file: sets the bytes of a fake file, as another application would. The version changes.
  putFile(name: string, bytes: string | Uint8Array): Promise<FakeFileState>;
  // GET /fakewopi/_file: the bytes of a fake file. It throws for a file that does not exist.
  getFile(name: string): Promise<Uint8Array>;
  // GET /fakewopi/_relay: the state of the relay room of the fake file. It is null while no room exists.
  relayInfo(room?: string): Promise<RelayRoomInfo | null>;
  // The bytes that the fake host holds for the file.
  hostContent(session: LaunchedSession): Promise<Uint8Array>;
  // Writes the first content of the empty fake file, with no lock. Call it before the first writer joins.
  setHostContent(session: LaunchedSession, content: string | Uint8Array): Promise<void>;
  // Takes the WOPI lock of the fake file for another editor, so that the next save of the server conflicts.
  takeForeignLock(session: LaunchedSession): Promise<void>;
  // GET /fakewopi/_state: size, version, PutFile count, and hash of a fake file (default f-local.md).
  fakeState(name?: string): Promise<FakeFileState>;
  // The last output of the server process (stdout and stderr).
  logs(): string;
  stop(): Promise<void>;
  // Stops the process and keeps the port and the data folder. restart() starts it again. The fake host in the
  // server process keeps its files in memory: a restart empties it, and the access tokens of the open pages
  // stop working. With a standalone host (option `host`) the host keeps all of it.
  stopProcess(signal?: NodeJS.Signals): Promise<void>;
  restart(opts?: { restoreWindowMs?: number }): Promise<void>;
  // SIGKILL: the process ends with no shutdown. It waits for the end of the process.
  kill(): Promise<void>;
  // Starts the process again on the same port, with the same session secret and the same host.
  // It waits for /healthz. It throws when the process runs.
  // `restoreWindowMs` replaces the restore window for this process and the next ones.
  start(opts?: { restoreWindowMs?: number }): Promise<void>;
  // True while the process runs.
  running(): boolean;
  // GET /fakewopi/_peers: the peer set that this server holds.
  peers(): Promise<PeersInfo>;
}

// A request that got no answer in time. Polling helpers retry after it until their own deadline.
export class RequestTimeoutError extends Error {}

// fetch with a limit on the wait: a stuck request must fail the test with a message, not hang it.
// The sandbox loopback sometimes loses a request, so a GET with no answer in 2 s is sent again.
export async function limitedFetch(input: string | URL, init: RequestInit = {}, ms = 10_000): Promise<Response> {
  const isGet = (init.method ?? "GET") === "GET";
  const attempts = isGet ? [2000, 2000, ms] : [ms];
  for (const [i, wait] of attempts.entries()) {
    try {
      return await fetch(input, { ...init, signal: AbortSignal.timeout(wait) });
    } catch (err: unknown) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      if (timedOut && i < attempts.length - 1) continue;
      const message = `${init.method ?? "GET"} ${String(input).replace(/access_token=[^&]+/, "access_token=...")} failed: ${String(err)}`;
      throw timedOut ? new RequestTimeoutError(message) : new Error(message);
    }
  }
  throw new Error("unreachable");
}

const builds = new Map<string, Promise<string>>();

// The default binary comes from the global setup of vitest (one build for each run, removed at the end).
// The variant with `webdist` and a run with no global setup build once for each process.
export function buildServer(webdist = false): Promise<string> {
  const prebuilt = process.env.BLOCKNOTE_WOPI_PREBUILT;
  if (!webdist && prebuilt && existsSync(prebuilt)) return Promise.resolve(prebuilt);
  const key = webdist ? "webdist" : "default";
  let pending = builds.get(key);
  if (!pending) {
    pending = doBuild(webdist);
    builds.set(key, pending);
  }
  return pending;
}

async function doBuild(webdist: boolean): Promise<string> {
  if (webdist && !existsSync(join(webDist, "index.html"))) {
    throw new Error("web/dist is missing: run `npm run build` in web/ first");
  }
  mkdirSync(binDir, { recursive: true });
  const out = join(binDir, webdist ? "blocknote-wopi-test-webdist" : "blocknote-wopi-test");
  const args = ["build", ...(webdist ? ["-tags", "webdist"] : []), "-o", out, "./cmd/blocknote-wopi"];
  await run("go", args, { cwd: repoRoot });
  return out;
}

// The standalone fake host: one build for each vitest run (global setup) or for each process.
export function buildFakeHost(): Promise<string> {
  const prebuilt = process.env.BLOCKNOTE_WOPI_FAKEWOPI_PREBUILT;
  if (prebuilt && existsSync(prebuilt)) return Promise.resolve(prebuilt);
  let pending = builds.get("fakewopi");
  if (!pending) {
    mkdirSync(binDir, { recursive: true });
    const out = join(binDir, "fakewopi-test");
    pending = run("go", ["build", "-o", out, "./cmd/fakewopi"], { cwd: repoRoot }).then(() => out);
    builds.set("fakewopi", pending);
  }
  return pending;
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => res(port));
    });
  });
}

// Typed calls of the test endpoints of a fake host at `url`.
export function fakeHostClient(url: string): FakeHostClient {
  const fileQuery = (file?: string) => (file === undefined ? "" : `file=${encodeURIComponent(file)}`);
  const send = async (method: string, path: string, query: string, what: string): Promise<Response> => {
    const r = await limitedFetch(`${url}/fakewopi/${path}${query ? `?${query}` : ""}`, { method });
    if (!r.ok) throw new Error(`${what} answered ${r.status}: ${await r.text()}`);
    return r;
  };
  const qs = (...parts: string[]) => parts.filter((p) => p !== "").join("&");
  return {
    url,
    putFile: async (name, bytes) => {
      const r = await limitedFetch(`${url}/fakewopi/_file?file=${encodeURIComponent(name)}`, { method: "PUT", body: bytes as BodyInit });
      if (!r.ok) throw new Error(`PUT _file ${name} answered ${r.status}: ${await r.text()}`);
      return (await r.json()) as FakeFileState;
    },
    getFile: async (name) => {
      const r = await limitedFetch(`${url}/fakewopi/_file?file=${encodeURIComponent(name)}`);
      if (!r.ok) throw new Error(`GET _file ${name} answered ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
    fakeState: async (name) => {
      const r = await limitedFetch(`${url}/fakewopi/_state${name === undefined ? "" : `?file=${encodeURIComponent(name)}`}`);
      if (!r.ok) throw new Error(`GET _state answered ${r.status}`);
      return (await r.json()) as FakeFileState;
    },
    failNext: async (op, status, count = 1, file) => {
      await send("POST", "_fail", qs(`op=${op}`, `status=${status}`, `count=${count}`, fileQuery(file)), "POST _fail");
    },
    delay: async (op, ms, file) => {
      await send("POST", "_delay", qs(`op=${op}`, `ms=${ms}`, fileQuery(file)), "POST _delay");
    },
    foreignLock: async (file, value) => {
      await send("POST", "_lock", qs(fileQuery(file), value === undefined ? "" : `value=${encodeURIComponent(value)}`), "POST _lock");
    },
    lockValue: async (file) => {
      const r = await send("GET", "_lock", fileQuery(file), "GET _lock");
      return ((await r.json()) as { lock: string }).lock;
    },
    expireLock: async (file) => {
      await send("DELETE", "_lock", fileQuery(file), "DELETE _lock");
    },
    setCanWrite: async (canWrite, opts = {}) => {
      await send("POST", "_can-write", qs(`value=${canWrite ? 1 : 0}`, opts.reported ? "reported=1" : "", fileQuery(opts.file)), "POST _can-write");
    },
    expireToken: async (accessToken) => {
      await send("POST", "_expire-token", `token=${encodeURIComponent(accessToken)}`, "POST _expire-token");
    },
    expireAllTokens: async () => {
      await send("POST", "_expire-token", "all=1", "POST _expire-token");
    },
    calls: async (file) => (await (await send("GET", "_calls", fileQuery(file), "GET _calls")).json()) as CallCounts,
    resetCalls: async (file) => {
      await send("DELETE", "_calls", fileQuery(file), "DELETE _calls");
    },
    reset: async () => {
      await send("POST", "_reset", "", "POST _reset");
    },
  };
}

export interface FakeHostProcess extends FakeHostClient {
  // The last output of the host process.
  logs(): string;
  stop(): Promise<void>;
}

// Starts the standalone fake host (cmd/fakewopi) on a free loopback port. It keeps its files, tokens, and locks
// until stop(). Give it to startServer with the option `host`.
export async function startFakeHost(opts: { binary?: string; startTimeoutMs?: number } = {}): Promise<FakeHostProcess> {
  const binary = opts.binary ?? process.env.BLOCKNOTE_WOPI_FAKEWOPI_BIN ?? (await buildFakeHost());
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let output = "";
  const proc = spawn(binary, ["-listen", `127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-8000);
  };
  proc.stdout?.on("data", collect);
  proc.stderr?.on("data", collect);
  const exited = new Promise<void>((res) => proc.once("exit", () => res()));
  const stop = async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }
  };
  try {
    await waitHealthy(url, proc, () => output, opts.startTimeoutMs ?? 20_000);
  } catch (err) {
    await stop();
    throw err;
  }
  return { ...fakeHostClient(url), logs: () => output, stop };
}

async function waitHealthy(url: string, child: ChildProcess, logs: () => string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`server exited with code ${child.exitCode}\n${logs()}`);
    }
    try {
      const r = await limitedFetch(`${url}/healthz`, {}, 3000);
      if (r.ok) return;
    } catch {
      // The port does not accept connections yet.
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server did not answer /healthz in ${timeoutMs} ms\n${logs()}`);
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const binary = opts.binary ?? process.env.BLOCKNOTE_WOPI_BIN ?? (await buildServer(opts.webdist));
  const dataDir = await mkdtemp(join(tmpdir(), "blocknote-wopi-"));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;

  const relayEnv = {
    ...(opts.relay ? { BLOCKNOTE_WOPI_FAKE_RELAY: JSON.stringify(opts.relay) } : {}),
    ...(opts.save ? { BLOCKNOTE_WOPI_FAKE_SAVE: JSON.stringify(opts.save) } : {}),
  };
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    BLOCKNOTE_WOPI_LISTEN_ADDR: `127.0.0.1:${port}`,
    BLOCKNOTE_WOPI_PUBLIC_URL: url,
    ...(opts.host ? { BLOCKNOTE_WOPI_FAKE_HOST_URL: opts.host.url } : { BLOCKNOTE_WOPI_FAKE_HOST: "1" }),
    ...(opts.peersFile
      ? { BLOCKNOTE_WOPI_FAKE_PEERS: opts.peersFile, BLOCKNOTE_WOPI_FAKE_PEERS_POLL_MS: String(opts.peersPollMs ?? 100) }
      : {}),
    BLOCKNOTE_WOPI_PROOF_KEY_PATH: join(dataDir, "proof-key.pem"),
    BLOCKNOTE_WOPI_SESSION_SECRET: "test-session-secret-0123456789abcdef-0123456789abcdef",
    BLOCKNOTE_WOPI_RESTORE_WINDOW: `${opts.restoreWindowMs ?? 0}ms`,
    ...relayEnv,
    ...opts.env,
  };
  let output = "";
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-8000);
  };
  const spawnChild = () => {
    const proc = spawn(binary, [], { cwd: dataDir, stdio: ["ignore", "pipe", "pipe"], env: environment });
    proc.stdout?.on("data", collect);
    proc.stderr?.on("data", collect);
    return { proc, exited: new Promise<void>((res) => proc.once("exit", () => res())) };
  };
  let current = spawnChild();
  const stopProcess = async (signal: NodeJS.Signals = "SIGTERM") => {
    const { proc, exited } = current;
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill(signal);
      const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
      await exited;
      clearTimeout(timer);
    }
  };
  const stop = async () => {
    await stopProcess();
    await rm(dataDir, { recursive: true, force: true });
  };
  const running = () => current.proc.exitCode === null && current.proc.signalCode === null;
  const start = async (startOpts: { restoreWindowMs?: number } = {}) => {
    if (startOpts.restoreWindowMs !== undefined && !opts.env?.BLOCKNOTE_WOPI_RESTORE_WINDOW) {
      environment.BLOCKNOTE_WOPI_RESTORE_WINDOW = `${startOpts.restoreWindowMs}ms`;
    }
    if (running()) throw new Error("the server process runs: kill() or stopProcess() it first");
    current = spawnChild();
    await waitHealthy(url, current.proc, () => output, opts.startTimeoutMs ?? 20_000);
  };

  try {
    await waitHealthy(url, current.proc, () => output, opts.startTimeoutMs ?? 20_000);
  } catch (err) {
    await stop();
    throw err;
  }

  const unescape = (v: string) =>
    v.replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

  // With a standalone host the launch page comes from the host and posts to this server.
  const hostUrl = opts.host?.url ?? url;
  const host = opts.host ?? fakeHostClient(url);

  const launchUrl: RunningServer["launchUrl"] = (user = "alice", file) =>
    `${hostUrl}/fakewopi/launch?user=${user}${file === undefined ? "" : `&file=${encodeURIComponent(file)}`}${opts.host ? `&editor=${encodeURIComponent(url)}` : ""}`;

  const launch: RunningServer["launch"] = async (user = "alice", launchOpts = {}) => {
    const form = await (await limitedFetch(launchUrl(user, launchOpts.file))).text();
    const action = /action="([^"]+)"/.exec(form)?.[1];
    const accessToken = /name="access_token" value="([^"]*)"/.exec(form)?.[1];
    const ttl = /name="access_token_ttl" value="([^"]*)"/.exec(form)?.[1];
    if (!action || !accessToken || !ttl) throw new Error(`the fake launch page has no form:\n${form}`);
    const ttlValue = launchOpts.ttlMs === undefined ? ttl : String(Date.now() + launchOpts.ttlMs);
    // A launch only creates a new session token, so it is safe to send it again after a lost request.
    const post = () =>
      limitedFetch(
        /^https?:/.test(unescape(action)) ? unescape(action) : url + unescape(action),
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ access_token: unescape(accessToken), access_token_ttl: ttlValue }),
        },
        4000,
      );
    let res: Response | undefined;
    for (let attempt = 1; !res; attempt++) {
      try {
        res = await post();
      } catch (err) {
        if (!(err instanceof RequestTimeoutError) || attempt === 3) throw err;
      }
    }
    const page = await res.text();
    const raw = /<script type="application\/json" id="mw-config">([\s\S]*?)<\/script>/.exec(page)?.[1];
    if (res.status !== 200 || !raw) throw new Error(`/launch answered ${res.status}:\n${page}`);
    const config = JSON.parse(raw) as LaunchedSession["config"];
    const wopiSrc = `${hostUrl}/fakewopi/files/${config.fileId}`;
    return {
      user,
      config,
      accessToken: unescape(accessToken),
      wopiSrc,
      wsUrl: `${url.replace(/^http/, "ws")}${config.wsPath}?room=${config.fileId}`,
      fileUrl: `${url}${config.apiBase}/file`,
    };
  };

  return {
    url,
    dataDir,
    host,
    logs: () => output,
    launchUrl,
    launch,
    pageConfig: async (user = "alice", file) => (await launch(user, { file })).config,
    putFile: host.putFile,
    getFile: host.getFile,
    relayInfo: async (room = "f-local") => {
      const r = await limitedFetch(`${url}/fakewopi/_relay?room=${room}`);
      if (r.status === 404) return null;
      return (await r.json()) as RelayRoomInfo;
    },
    hostContent: async (session) => {
      const r = await limitedFetch(`${session.wopiSrc}/contents?access_token=${session.accessToken}`);
      if (!r.ok) throw new Error(`host GetFile answered ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
    setHostContent: async (session, content) => {
      const r = await limitedFetch(`${session.wopiSrc}/contents?access_token=${session.accessToken}`, {
        method: "POST",
        headers: { "X-WOPI-Override": "PUT" },
        body: content as BodyInit,
      });
      if (!r.ok) throw new Error(`host PutFile answered ${r.status}`);
    },
    takeForeignLock: async (session) => {
      const foreign = "foreign-editor-lock";
      const post = (headers: Record<string, string>) =>
        limitedFetch(`${session.wopiSrc}?access_token=${session.accessToken}`, {
          method: "POST",
          headers: { "X-WOPI-Override": "LOCK", "X-WOPI-Lock": foreign, ...headers },
        });
      for (let i = 0; i < 20; i++) {
        let r = await post({});
        if (r.status === 200) return;
        const current = r.headers.get("X-WOPI-Lock") ?? "";
        if (current === foreign) return;
        r = await post({ "X-WOPI-OldLock": current });
        if (r.status === 200) return;
      }
      throw new Error("could not take the lock of the fake file");
    },
    fakeState: host.fakeState,
    stop,
    stopProcess,
    restart: async (startOpts) => {
      await stopProcess();
      await start(startOpts);
    },
    kill: () => stopProcess("SIGKILL"),
    start,
    running,
    peers: async () => {
      const r = await limitedFetch(`${url}/fakewopi/_peers`);
      if (!r.ok) throw new Error(`GET _peers answered ${r.status}`);
      return (await r.json()) as PeersInfo;
    },
  };
}
