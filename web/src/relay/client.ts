import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import {
  ClientErrorCode,
  FrameError,
  PROTOCOL_VERSION,
  RoomWireState,
  decodeServerFrame,
  encodeClientFrame,
  type ClientFrame,
  type ServerFrame,
} from "./frames";
import { addsToDoc, isEmptyUpdate, packUpdates } from "./pack";
import { readErrorBody } from "./errorBody";

export type RelayState =
  | "idle"
  | "connecting"
  | "solo"
  | "waiting"
  | "seeding"
  | "replay"
  | "synced"
  | "reconnecting"
  | "closed";

/** What the application must do after a close (docs/PROTOCOL.md section 15). */
export type CloseAction =
  | "reconnect"
  | "reconnect-delayed"
  | "fatal"
  | "reload-page"
  | "reopen-from-host"
  | "document-damaged"
  | "update-too-large"
  | "destroyed";

export interface CloseReason {
  /** The WebSocket close code. 1000 for destroy(). 1006 when the network failed. */
  code: number;
  action: CloseAction;
  message: string;
}

/** Maps a close code to the action of PROTOCOL.md section 15. An unknown code is a network fault. */
export function closeReasonFor(code: number, detail = ""): CloseReason {
  const make = (action: CloseAction, message: string): CloseReason => ({
    code,
    action,
    message: detail ? `${message} (${detail})` : message,
  });
  switch (code) {
    case 1009:
      return make("fatal", "A frame or the room is too large");
    case 1013:
      return make("reconnect-delayed", "The server is overloaded, the room is full, or the connection is too slow");
    case 4400:
      return make("fatal", "Protocol error");
    case 4401:
      return make("reopen-from-host", "The token is not valid or it expired");
    case 4403:
      return make("fatal", "The connection has no permission");
    case 4408:
      return make("reconnect", "Timeout of the join or of the seed");
    case 4409:
      return make("reload-page", "Editor mismatch");
    case 4410:
      return make("reconnect", "The room moves or the server stops");
    case 4411:
      return make("reopen-from-host", "Another page took over this session");
    case 4421:
      return make("reconnect", "This replica does not own the file");
    case 4426:
      return make("reload-page", "The client is too old");
    case 4429:
      return make("reconnect-delayed", "Rate limit");
    default:
      return make("reconnect", "The connection closed");
  }
}

/**
 * Why the file push stopped for good: the application shows a message.
 * `editor-mismatch`: 409 with that code, the file is open with another editor. `invalid-document`: 422, the server refused the body.
 * `no-write-session`: 403, the session of this page cannot write.
 */
export type PushStop = "reopen-from-host" | "file-too-large" | "editor-mismatch" | "invalid-document" | "no-write-session";

/** An error of the seed function that carries an HTTP status. The client reads `status` (docs/PROTOCOL.md section 15). */
export class SeedLoadError extends Error {
  readonly status: number;
  /** The `code` of the JSON body of the answer, when it has one. */
  readonly code: string | undefined;
  constructor(status: number, message = `The file load of the seed answered ${status}`, code?: string) {
    super(message);
    this.name = "SeedLoadError";
    this.status = status;
    this.code = code;
  }
}

/** The `code` of a JSON error body, or undefined for any other body. */
export function errorCodeOf(body: ArrayBuffer | undefined): string | undefined {
  if (!body || body.byteLength === 0 || body.byteLength > 4096) return undefined;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    const code = (value as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function httpStatusOf(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export interface RelayStatus {
  state: RelayState;
  canWrite: boolean;
  /** True while this client has the syncer role. */
  syncer: boolean;
  /** True when the editor can accept input: a writer in the state synced. */
  editable: boolean;
  epoch: string;
  gen: number;
  /** The last close, or the reason of the state closed. */
  reason: CloseReason | null;
  /** Number of local updates that the relay did not acknowledge. */
  unacked: number;
  /** True after a 409 of the file push, until the next RESET. */
  pushBlocked: boolean;
  /** Number of document changes that this client made itself since it was created, not counting a seed. */
  localUpdates: number;
  /**
   * True while a writer holds a local update that no stored file covers yet. The relay tells each client
   * the log position of the stored file (the STORED frame), and an ACK names the position of its update.
   * A syncer is also unsaved while a change of its document waits for a push that got 204 (or 202 with
   * nothing to save). A 202 for a push that started with an update that has no ACK does not count.
   */
  unsaved: boolean;
  /** Set when the file push stopped: 401 gives "reopen-from-host", 413 gives "file-too-large", 422 gives "invalid-document". */
  pushStopped?: PushStop | null;
  /** True after 3 failed pushes in sequence, or 30 s of failures, until a push gets an answer that is not a failure. The client tries again. */
  pushUnreachable?: boolean;
}

/** The payload of the `conflict-state` event. `reason` is absent or empty when the server names no reason. */
export interface ConflictState {
  inConflict: boolean;
  saveStalled: boolean;
  reason?: string;
}

/** What the page knows of the host file: it holds the content of `version` and the log entries below `coverPos` when `saved` is true. */
export interface HostRecord {
  version: string;
  coverPos: number;
  saved: boolean;
}

export type RelayEvent =
  | { name: "conflict-state"; payload: ConflictState }
  | { name: "reload-required"; payload: Record<string, never> }
  | { name: "token-expiring"; payload: { userId: string } }
  | { name: "unknown"; rawName: string; payload: unknown };

/** "superseded": the server stores a file with a higher log position already (HTTP 200). The client does nothing. */
export type PushResult = "stored" | "not-stored" | "superseded" | "stale" | "skipped" | "error";

export interface SeedContext {
  /** The signal aborts when a new seed request or a RESET replaces this seed. */
  signal: AbortSignal;
  gen: number;
}

export interface RelayEvents {
  state: RelayStatus;
  /**
   * The client created a new Y.Doc. Bind the editor to `doc` again.
   * `discardedChanges` is true when `previous` held a local edit that no stored file covered (see `RelayStatus.unsaved`).
   * Then `previous` stays alive and readable: the application serialises it to offer a copy,
   * and the application must call `previous.destroy()`. Otherwise the client destroys `previous` after the handlers return.
   */
  doc: { doc: Y.Doc; previous: Y.Doc; discardedChanges: boolean };
  role: { syncer: boolean };
  event: RelayEvent;
  close: CloseReason;
  error: { source: string; error: Error };
  push: { result: PushResult; status?: number; reason: string };
  /**
   * WELCOME arrived. `mode` tells how the client treats the local copy: "fresh" (discard it or
   * start with none), "resume" (the relay sends the entries from `next`), "diff" (the client
   * sends what the relay lacks), or "restore" (the relay asks this client for the seed: it keeps its document).
   */
  join: { mode: "fresh" | "resume" | "diff" | "restore"; epochChanged: boolean; canWrite: boolean; wireState: number };
  /** The value of `holdsUnstoredEdits()` changed. The browser hook uses it to guard the close of the page. */
  edits: { unstored: boolean };
}

export interface RelayClientOptions {
  /** Absolute ws:// or wss:// URL of the endpoint, with `?room=<fileId>`. */
  url: string;
  /** The session token. */
  token: string;
  editor: string;
  schema: number;
  /**
   * Fills the fresh document with the content of the file. The application loads the file
   * with GET /api/file and converts it. The client sends the document when the promise resolves.
   * When the function throws, the client closes the socket with 4000, so that another writer seeds.
   * An error with a numeric `status` (see SeedLoadError) decides what follows: 401 closes the client
   * with "reopen-from-host", 403, 404, and 415 close it with "fatal", any other error reconnects with back-off.
   */
  onSeed: (doc: Y.Doc, ctx: SeedContext) => void | Promise<void>;
  /**
   * Returns the file bytes of the current document, or null to push nothing. Only the syncer calls it. It must read the
   * document at the moment of the call: the client reads the log position at the same moment, and the file must not
   * hold entries above it. A wait that comes before the read belongs in `beforePush`.
   */
  serialise?: () => Uint8Array | null | Promise<Uint8Array | null>;
  /** A push waits for this promise before it reads the position and calls `serialise`. A push at "unload" does not wait. */
  beforePush?: () => Promise<unknown> | null | undefined;
  /** The file id. It is the `room` parameter of the file push. */
  fileId?: string;
  /** Absolute URL of `PUT /api/file`, without a query. The file push needs it with `serialise`. */
  fileUrl?: string;
  /** The user id of the session. The client passes token-expiring events for this user only. */
  userId?: string;

  /** The file push starts this long after the last change. Default 2 s. */
  pushDebounceMs?: number;
  /** The file push starts at the latest this long after the first change that no push covers. Default 10 s. */
  pushMaxWaitMs?: number;
  /** Sets `pushDebounceMs` and `pushMaxWaitMs` to one value (a fixed delay) when they are not set. */
  pushIntervalMs?: number;
  /** Delay that merges local updates into one frame. Default 10 ms. The minimum is 6 ms. */
  batchMs?: number;
  /**
   * Largest update in one frame. Default 15 MiB, below the MaxFrameBytes of the relay (16 MiB).
   * The client never cuts the update of an edit: an edit above this size stops the client (action `update-too-large`).
   */
  maxUpdateBytes?: number;
  /** Largest SNAPSHOT state. Default 15 MiB. The relay closes a socket whose frame is above its MaxFrameBytes (16 MiB). */
  maxSnapshotBytes?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  /** Time that WELCOME can take after the socket opens. Default 10 s. */
  joinTimeoutMs?: number;
  backoff?: { minMs?: number; maxMs?: number; delayedMs?: number };

  WebSocket?: typeof WebSocket;
  fetch?: typeof fetch;
  createDoc?: () => Y.Doc;
  random?: () => number;
}

type Listener<T> = (value: T) => void;

const REMOTE = Symbol("relay-remote");
const REMOTE_AWARENESS = Symbol("relay-awareness");

// The relay limits each connection to 200 frames each second. This gap keeps UPDATE frames below it.
const MIN_BATCH_MS = 6;
/** Below the default MaxFrameBytes of the relay by more than its frame overhead. A test compares it with `internal/relay`. */
export const DEFAULT_MAX_UPDATE_BYTES = 15 << 20;
const AWARENESS_THROTTLE_MS = 40;
// A resume that sends more frames than this merges them: the burst limit of the relay is 400 frames.
const MAX_RESEND_FRAMES = 64;
// Browsers limit the body of a keepalive request to 64 KiB.
const KEEPALIVE_MAX_BYTES = 60_000;
const PUSH_RETRY_MAX_MS = 60_000;
const PUSH_UNREACHABLE_FAILURES = 3;
const PUSH_STOP_BY_STATUS: Partial<Record<number, PushStop>> = {
  401: "reopen-from-host",
  403: "no-write-session",
  409: "editor-mismatch",
  413: "file-too-large",
  422: "invalid-document",
};
const PUSH_UNREACHABLE_MS = 30_000;
// A page that holds a document waits at most this long to reconnect: the server keeps the seed of a new room for a restore window.
const HOLDER_MAX_RECONNECT_MS = 3000;
// A push that got 409 "stale" waits this long for a RESET or a close before the page connects again.
const STALE_RESET_MS = 10_000;

function pushOutcomeOf(status: number, code: string | undefined, epochChanged: boolean): PushResult {
  if (epochChanged) return "skipped";
  if (status === 204) return "stored";
  if (status === 200) return "superseded";
  if (status === 202) return "not-stored";
  if (status === 409 && code !== "editor-mismatch") return "stale";
  return "error";
}

interface QueueItem {
  update: Uint8Array;
  /** The count of local changes (RelayClient.localSeq) up to the last change that the update holds. */
  local: number;
  /** The seq on the current connection. 0 when the update was not sent on it. */
  seq: number;
}

interface Connection {
  id: number;
  ws: WebSocket;
  seq: number;
  welcomed: boolean;
  /** True when the JOIN of this socket carried a host version. Only such a socket can be the restore seeder. */
  claimed: boolean;
  /** The `unsaved` flag of the JOIN of this socket. */
  claimedUnsaved: boolean;
  open: boolean;
  nonce: number;
  pendingPing: number;
  pingTimer: ReturnType<typeof setTimeout> | null;
  pongTimer: ReturnType<typeof setTimeout> | null;
  joinTimer: ReturnType<typeof setTimeout> | null;
}

type ReplayMode = "fresh" | "resume" | "diff";

interface Replay {
  mode: ReplayMode;
  scratch: Y.Doc | null;
}

/**
 * Client of the relay protocol (docs/PROTOCOL.md). It owns the Y.Doc and the awareness.
 *
 * Life cycle: create it, add listeners, call connect(), call destroy() at the end.
 * Bind the editor to `client.doc` and to the `doc` event. Keep the editor read-only until
 * `status.editable` is true.
 */
export class RelayClient {
  readonly awareness: Awareness;

  private readonly opts: RelayClientOptions;
  private readonly WS: typeof WebSocket;
  private createDoc: () => Y.Doc;
  private readonly rand: () => number;
  private readonly batchMs: number;
  private readonly maxUpdateBytes: number;

  private readonly listeners = new Map<keyof RelayEvents, Set<Listener<never>>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly awarenessCarrier: Y.Doc;

  private currentDoc: Y.Doc;
  private docPristine = true;
  private docHandler: (update: Uint8Array, origin: unknown) => void;

  private state: RelayState = "idle";
  private reason: CloseReason | null = null;
  private canWrite = false;
  private syncer = false;
  private epoch = "";
  private instance = "";
  private gen = 0;
  private next = 0;
  private connections = 0;
  private attempt = 0;
  private destroyed = false;

  private conn: Connection | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private replay: Replay | null = null;

  private queue: QueueItem[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;

  private seedToken = 0;
  private seedAbort: AbortController | null = null;
  private seeding = false;

  private awarenessTimer: ReturnType<typeof setTimeout> | null = null;

  private changeSeq = 0;
  private localUpdates = 0;
  private pushedSeq = 0;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private staleTimer: ReturnType<typeof setTimeout> | null = null;
  private unstoredEdits = false;
  private pushing = false;
  private pushAgain = false;
  private pushBlocked = false;
  private pushWaitsForAck = false;
  private pushStopped: PushStop | null = null;
  private pushFailures = 0;
  private pushFailingSince: number | null = null;
  private pushUnreachable = false;
  // Counts the push requests of this client. The server uses it to order two pushes at one position.
  private pushCounter = 0;
  private dirtySince: number | null = null;
  private localSeq = 0;
  private storedLocalSeq = 0;
  /** The log position of the stored file of this epoch. */
  private storedPos = 0;
  /** Local changes that the relay acknowledged, with the log position after them. They wait for a stored file. */
  private ackedLocal: Array<{ local: number; next: number }> = [];
  private lastSeedGen = 0;

  private conflictKnown: ConflictState = { inConflict: false, saveStalled: false };
  // Counts the conflict-state events. A poll answer that started before the last event is older than the event.
  private conflictEvents = 0;
  /** The last valid `host-version` event for the epoch and the instance of the page. */
  private hostRecord: HostRecord | null = null;
  // The last host version that this document covers in this epoch. It outlives the record: a new room instance or a restore seed
  // drops the record because the log positions change, but the document still holds all content of that host file.
  private coveredVersion = "";
  // True when the record that the page dropped for a new instance said that the host file lacks content of this document.
  private staleUnsaved = false;
  // True for a writer that made an edit, or got an entry after its first sync, in this epoch. With no record, it cannot know
  // that the host file holds that content.
  private touched = false;
  private syncedInEpoch = false;
  // True from a restore request until the next SYNCED: a close in between leaves the log positions of this page unusable.
  private restoring = false;
  private seedCopy: QueueItem[] = [];

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
    this.WS = opts.WebSocket ?? globalThis.WebSocket;
    this.createDoc = opts.createDoc ?? (() => new Y.Doc());
    this.rand = opts.random ?? Math.random;
    this.batchMs = Math.max(MIN_BATCH_MS, opts.batchMs ?? 10);
    this.maxUpdateBytes = opts.maxUpdateBytes ?? DEFAULT_MAX_UPDATE_BYTES;
    // A separate document owns the awareness client id, so the id and the clock survive a new Y.Doc.
    this.awarenessCarrier = new Y.Doc();
    this.awareness = new Awareness(this.awarenessCarrier);
    this.awareness.on("update", this.onAwarenessUpdate);
    // y-prosemirror draws a cursor for each awareness state whose id differs from `doc.clientID`.
    // Each document of this client takes the awareness id, or the editor draws the cursor of its own user.
    const make = this.createDoc;
    this.createDoc = () => {
      const doc = make();
      doc.clientID = this.awarenessCarrier.clientID;
      return doc;
    };
    this.currentDoc = this.createDoc();
    this.docHandler = (update, origin) => this.onDocUpdate(update, origin);
    this.currentDoc.on("update", this.docHandler);
  }

  /** The current document. It changes at an epoch change: listen to the `doc` event. */
  get doc(): Y.Doc {
    return this.currentDoc;
  }

  get status(): RelayStatus {
    return {
      state: this.state,
      canWrite: this.canWrite,
      syncer: this.syncer,
      editable: this.canWrite && this.state === "synced",
      epoch: this.epoch,
      gen: this.gen,
      reason: this.reason,
      unacked: this.queue.length,
      pushBlocked: this.pushBlocked,
      localUpdates: this.localUpdates,
      unsaved: this.isUnsaved(),
      pushStopped: this.pushStopped,
      pushUnreachable: this.pushUnreachable,
    };
  }

  /**
   * True when the page can hold content that the host file lacks: it has no record for its epoch and instance,
   * or the record says that the file lacks log entries, or the page is ahead of the record, or a local update has no ACK.
   */
  hasUnsavedContent(): boolean {
    const r = this.hostRecord;
    return r === null || !r.saved || this.next > r.coverPos || this.queue.length > 0;
  }

  /**
   * True when this page holds a local edit that the server memory lacks (no ACK), or that no stored file covers yet.
   * A page that only waits offline with no local edit, a reader, and a syncer that only got edits of others give false.
   */
  holdsUnstoredEdits(): boolean {
    if (!this.canWrite || this.destroyed) return false;
    return this.queue.length > 0 || (this.pushConfigured() && this.writerHasUnstored());
  }

  private noteEdits(): void {
    const unstored = this.holdsUnstoredEdits();
    if (unstored === this.unstoredEdits) return;
    this.unstoredEdits = unstored;
    this.emit("edits", { unstored });
  }

  /** The host version of the record, or an empty string when the page has no record. `JOIN` sends it. */
  hostVersion(): string {
    return this.hostRecord?.version ?? "";
  }

  /** Adds a listener. It returns the function that removes it. */
  on<K extends keyof RelayEvents>(type: K, fn: Listener<RelayEvents[K]>): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn as Listener<never>);
    return () => set.delete(fn as Listener<never>);
  }

  /** Opens the socket. Call it one time. */
  connect(): void {
    if (this.destroyed || this.state !== "idle") return;
    this.openSocket();
  }

  /** Call it when the network comes back (the `online` event): it skips the reconnect delay. */
  reconnectNow(): void {
    if (this.destroyed || this.state !== "reconnecting") return;
    this.clearTimer("reconnect");
    this.openSocket();
  }

  /** Call it when the page becomes visible again: it checks the connection with a PING at once. */
  checkConnection(): void {
    const c = this.conn;
    if (this.destroyed || !c || !c.open || !c.welcomed) return;
    if (c.pendingPing === 0) this.sendPing(c);
  }

  /**
   * Pushes the file bytes now. Only the syncer in the state synced does it.
   * `attachBrowserHooks` calls it with "hidden" when the page becomes hidden and with "unload" at `pagehide`.
   * Both send the pending batch of updates on the socket first and push at once, with `keepalive` when the body
   * is small. "unload" is always its own request, also while another push runs. A clean document sends nothing.
   */
  pushNow(reason = "manual"): Promise<PushResult> {
    if (reason === "hidden" || reason === "unload") return this.pushAtExit(reason);
    return this.push(reason);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.seedToken++;
    this.seedAbort?.abort();
    this.seedAbort = null;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.reconnectTimer = this.flushTimer = this.awarenessTimer = this.pushTimer = this.staleTimer = null;
    const c = this.conn;
    this.conn = null;
    if (c) this.detach(c, 1000, "client closed");
    this.replay?.scratch?.destroy();
    this.replay = null;
    this.reason = { code: 1000, action: "destroyed", message: "The client was destroyed" };
    this.syncer = false;
    this.state = "closed";
    this.emit("state", this.status);
    this.awareness.off("update", this.onAwarenessUpdate);
    this.awareness.destroy();
    this.awarenessCarrier.destroy();
    this.currentDoc.off("update", this.docHandler);
    this.currentDoc.destroy();
    this.listeners.clear();
  }

  // Events

  private emit<K extends keyof RelayEvents>(type: K, value: RelayEvents[K]): void {
    const set = this.listeners.get(type);
    if (set) {
      for (const fn of [...set]) {
        try {
          (fn as Listener<RelayEvents[K]>)(value);
        } catch (err) {
          console.error(`relay: a "${type}" listener threw`, err);
        }
      }
    }
    if (type !== "edits" && !this.destroyed) this.noteEdits();
  }

  private fail(source: string, err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.emit("error", { source, error });
  }

  private setState(state: RelayState): void {
    if (this.state === state || this.destroyed) return;
    this.state = state;
    this.emit("state", this.status);
  }

  // Timers. All timers go through these two functions, so destroy() can clear them.

  private later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private cancel(t: ReturnType<typeof setTimeout> | null): void {
    if (t === null) return;
    clearTimeout(t);
    this.timers.delete(t);
  }

  private clearTimer(name: "reconnect" | "flush" | "awareness" | "push" | "stale"): void {
    switch (name) {
      case "reconnect":
        this.cancel(this.reconnectTimer);
        this.reconnectTimer = null;
        break;
      case "flush":
        this.cancel(this.flushTimer);
        this.flushTimer = null;
        break;
      case "awareness":
        this.cancel(this.awarenessTimer);
        this.awarenessTimer = null;
        break;
      case "push":
        this.cancel(this.pushTimer);
        this.pushTimer = null;
        break;
      case "stale":
        this.cancel(this.staleTimer);
        this.staleTimer = null;
        break;
    }
  }

  // Socket

  private openSocket(): void {
    this.setState("connecting");
    const ws = new this.WS(this.opts.url);
    ws.binaryType = "arraybuffer";
    const c: Connection = {
      id: ++this.connections,
      ws,
      seq: 0,
      welcomed: false,
      claimed: false,
      claimedUnsaved: false,
      open: false,
      nonce: 0,
      pendingPing: 0,
      pingTimer: null,
      pongTimer: null,
      joinTimer: null,
    };
    this.conn = c;
    c.joinTimer = this.later(() => this.dropConnection(c, 4408, "no WELCOME"), this.opts.joinTimeoutMs ?? 10_000);
    ws.onopen = () => {
      if (this.conn !== c) return;
      c.open = true;
      const claim = this.joinClaim();
      c.claimed = claim.hostVersion !== "";
      c.claimedUnsaved = claim.unsaved;
      this.sendFrame(c, {
        type: "join",
        version: PROTOCOL_VERSION,
        token: this.opts.token,
        editor: this.opts.editor,
        schema: this.opts.schema,
        epoch: this.epoch,
        instance: this.instance,
        next: this.next,
        counter: c.id,
        hostVersion: claim.hostVersion,
        unsaved: claim.unsaved,
      });
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.conn !== c) return;
      this.onMessage(c, ev.data);
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.conn !== c) return;
      this.onSocketClosed(c, ev.code, ev.reason);
    };
    ws.onerror = () => {
      // A close event follows an error.
    };
  }

  // The server restores the room from this page only with a claim. A page that cannot give the full state in one frame makes none.
  // The encode runs here, at a JOIN with an epoch, and never while the user types.
  private joinClaim(): { hostVersion: string; unsaved: boolean } {
    const none = { hostVersion: "", unsaved: false };
    if (!this.canWrite || this.epoch === "" || this.docPristine || this.coveredVersion === "") return none;
    if (Y.encodeStateAsUpdate(this.currentDoc).length > this.maxUpdateBytes) return none;
    return { hostVersion: this.hostRecord?.version ?? this.coveredVersion, unsaved: this.hasUnsavedContent() };
  }

  private detach(c: Connection, code: number, why: string): void {
    this.cancel(c.pingTimer);
    this.cancel(c.pongTimer);
    this.cancel(c.joinTimer);
    c.pingTimer = c.pongTimer = c.joinTimer = null;
    c.ws.onopen = c.ws.onmessage = c.ws.onclose = c.ws.onerror = null;
    try {
      c.ws.close(code, why);
    } catch {
      // The socket is already closed.
    }
  }

  // Closes our side and acts as if the server closed. A dead peer may never send a close event.
  private dropConnection(c: Connection, code: number, why: string, reason?: CloseReason): void {
    if (this.conn !== c) return;
    this.detach(c, code === 1006 ? 1000 : code, why);
    this.onSocketClosed(c, code, why, reason);
  }

  private sendFrame(c: Connection, f: ClientFrame): boolean {
    if (this.conn !== c || !c.open) return false;
    try {
      c.ws.send(encodeClientFrame(f));
      return true;
    } catch (err) {
      this.fail("send", err);
      this.dropConnection(c, 1006, "send failed");
      return false;
    }
  }

  private onMessage(c: Connection, data: unknown): void {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      this.fail("frame", new FrameError("the server sent a text message"));
      this.dropConnection(c, 4400, "text message");
      return;
    }
    let f: ServerFrame;
    try {
      f = decodeServerFrame(bytes);
    } catch (err) {
      this.fail("frame", err);
      this.dropConnection(c, 4400, "bad frame");
      return;
    }
    if (!c.welcomed && f.type !== "welcome") {
      this.fail("frame", new FrameError(`got ${f.type} before welcome`));
      this.dropConnection(c, 4400, "frame before welcome");
      return;
    }
    switch (f.type) {
      case "welcome":
        return this.onWelcome(c, f);
      case "reset":
        return this.onReset(f);
      case "state":
        return this.onStateFrame(f.k, f.state);
      case "entry":
        return this.onEntry(f.index, f.update);
      case "synced":
        return this.onSynced(c, f.next);
      case "ack":
        return this.onAck(f.seq, f.next);
      case "server-awareness":
        return this.onServerAwareness(f.data);
      case "seed-request":
        return f.mode === 1 ? this.onRestoreRequest(c, f.gen) : void this.onSeedRequest(c, f.gen);
      case "snapshot-request":
        return this.onSnapshotRequest(c, f.gen, f.k);
      case "role":
        return this.onRole(f.syncer);
      case "event":
        return this.onEventFrame(f.name, f.payload);
      case "pong":
        return this.onPong(c, f.nonce);
      case "stored":
        return this.onStored(f.gen, f.pos);
    }
  }

  private onSocketClosed(c: Connection, code: number, detail: string, override?: CloseReason): void {
    if (this.conn !== c) return;
    this.conn = null;
    this.cancel(c.pingTimer);
    this.cancel(c.pongTimer);
    this.cancel(c.joinTimer);
    this.clearTimer("flush");
    this.clearTimer("awareness");
    this.clearTimer("push");
    this.clearTimer("stale");
    this.pushBlocked = false;
    this.dirtySince = null;
    this.resetPushFailures();
    this.seedToken++;
    this.seedAbort?.abort();
    this.seedAbort = null;
    this.seeding = false;
    this.replay?.scratch?.destroy();
    this.replay = null;
    for (const item of this.queue) item.seq = 0;
    // A restore seed that did not end: the room may drop its log and take the seed of another page. The positions of
    // this page and the ACK of its seed update then mean nothing, so the next JOIN must not resume: the diff mode runs.
    if (this.restoring) {
      this.restoring = false;
      this.instance = "";
    }
    this.pushWaitsForAck = false;
    const wasSyncer = this.syncer;
    this.syncer = false;
    if (wasSyncer) this.emit("role", { syncer: false });

    const reason = override ?? closeReasonFor(code, detail);
    this.reason = reason;
    this.emit("close", reason);
    switch (reason.action) {
      case "reconnect":
      case "reconnect-delayed":
        // The first try after 4421 has no delay: the new owner of the file is ready, and the restore window is short.
        this.scheduleReconnect(reason.action === "reconnect-delayed", code === 4421 && override === undefined && this.attempt === 0);
        return;
      default:
        this.setState("closed");
    }
  }

  private scheduleReconnect(delayed: boolean, now = false): void {
    const b = this.opts.backoff ?? {};
    const min = b.minMs ?? 250;
    let max = b.maxMs ?? 10_000;
    if (this.canWrite && this.epoch !== "" && !this.docPristine) max = Math.min(max, HOLDER_MAX_RECONNECT_MS);
    let delay = Math.min(max, min * 2 ** this.attempt);
    delay = delay * (0.5 + this.rand() / 2);
    if (now) delay = 0;
    else if (delayed) delay = Math.max(delay, b.delayedMs ?? 3000);
    this.attempt++;
    this.setState("reconnecting");
    this.reconnectTimer = this.later(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  // Join and room state

  private replaceDoc(): void {
    if (this.docPristine) return;
    const previous = this.currentDoc;
    const discardedChanges = this.unsavedForDiscard();
    this.hostRecord = null;
    this.coveredVersion = "";
    this.staleUnsaved = false;
    this.touched = this.syncedInEpoch = false;
    this.localSeq = this.storedLocalSeq = 0;
    previous.off("update", this.docHandler);
    this.queue = [];
    this.seedCopy = [];
    this.clearTimer("flush");
    const doc = this.createDoc();
    doc.on("update", this.docHandler);
    this.currentDoc = doc;
    this.docPristine = true;
    this.seedToken++;
    this.seedAbort?.abort();
    this.seedAbort = null;
    this.seeding = false;
    this.emit("doc", { doc, previous, discardedChanges });
    if (!discardedChanges) previous.destroy();
  }

  // A room with no epoch yet (the restore window, or no writer) tells nothing about the history of a writer: the writer keeps its
  // document and decides when the room gets an epoch. A reader holds no content of its own, so it takes the empty room.
  private keepsEpoch(epoch: string): boolean {
    return epoch === "" && this.canWrite && this.epoch !== "";
  }

  private newEpoch(epoch: string, gen: number): void {
    const changed = epoch !== this.epoch && !this.keepsEpoch(epoch);
    this.gen = gen;
    if (changed) {
      this.replaceDoc();
      this.epoch = epoch;
      this.next = 0;
      this.storedPos = 0;
      this.ackedLocal = [];
      this.hostRecord = null;
      this.coveredVersion = "";
      this.staleUnsaved = false;
      this.touched = this.syncedInEpoch = false;
      this.pushBlocked = false;
      this.pushWaitsForAck = false;
      this.resetPushFailures();
      if (this.pushStopped === "file-too-large") this.pushStopped = null;
      this.clearTimer("push");
      this.clearTimer("stale");
    }
  }

  private enterRoomState(wire: number, mode: ReplayMode): void {
    this.replay?.scratch?.destroy();
    this.replay = null;
    if (wire === RoomWireState.Solo) {
      this.setState("solo");
    } else if (wire === RoomWireState.Waiting) {
      this.setState("waiting");
    } else {
      this.replay = { mode, scratch: mode === "diff" ? this.createDoc() : null };
      this.setState("replay");
    }
  }

  private onWelcome(c: Connection, f: Extract<ServerFrame, { type: "welcome" }>): void {
    c.welcomed = true;
    this.cancel(c.joinTimer);
    c.joinTimer = null;
    this.canWrite = f.canWrite;
    const epochChanged = f.epoch !== this.epoch && !this.keepsEpoch(f.epoch);
    const instanceChanged = f.instance !== this.instance;
    if (instanceChanged) this.lastSeedGen = 0;
    this.instance = f.instance;
    this.newEpoch(f.epoch, f.gen);
    // The positions belong to one instance. The document and the updates with no ACK stay.
    if (instanceChanged) {
      this.dropRecord();
      this.next = 0;
      this.storedPos = 0;
      this.ackedLocal = [];
    }
    this.storedPos = Math.max(this.storedPos, f.stored);
    this.applyStored();
    this.seeding = false;
    this.seedToken++;
    let mode: ReplayMode = "fresh";
    if (!epochChanged && !this.docPristine) mode = f.resume ? "resume" : "diff";
    this.enterRoomState(f.state, mode);
    this.startHeartbeat(c);
    const restoring = f.restore && mode !== "fresh" && f.canWrite;
    this.emit("join", { mode: restoring ? "restore" : mode, epochChanged, canWrite: f.canWrite, wireState: f.state });
  }

  private onReset(f: Extract<ServerFrame, { type: "reset" }>): void {
    const epochChanged = f.epoch !== this.epoch && !this.keepsEpoch(f.epoch);
    this.newEpoch(f.epoch, f.gen);
    this.seeding = false;
    this.seedToken++;
    this.seedAbort?.abort();
    this.seedAbort = null;
    this.clearTimer("push");
    this.clearTimer("stale");
    this.pushBlocked = false;
    if (this.syncer) {
      this.syncer = false;
      this.emit("role", { syncer: false });
    }
    // Entries that the relay did not acknowledge belong to the old history.
    if (epochChanged) {
      this.queue = [];
      this.seedCopy = [];
    } else if (f.state === RoomWireState.Live && !this.docPristine) this.queue = [];
    let mode: ReplayMode = "fresh";
    if (!epochChanged && !this.docPristine) mode = "diff";
    this.enterRoomState(f.state, mode);
    this.noteEdits();
  }

  // Replay

  private onStateFrame(k: number, state: Uint8Array): void {
    const r = this.replay;
    if (!r) return;
    this.docPristine = false;
    if (!this.applyReplay(r, state, { code: ClientErrorCode.State, index: k })) return;
    this.next = Math.max(this.next, k);
  }

  private onEntry(index: number, update: Uint8Array): void {
    const r = this.replay;
    let applied: boolean;
    if (r) {
      applied = this.applyReplay(r, update, { code: ClientErrorCode.Entry, index });
    } else if (this.state === "synced") {
      const seq = this.changeSeq;
      applied = this.applyRemote(this.currentDoc, update, { code: ClientErrorCode.Entry, index });
      // An entry that adds nothing makes no Yjs event, but the relay is edited now: the syncer must store it.
      if (applied && this.changeSeq === seq) {
        this.changeSeq++;
        this.markChanged();
      }
    } else {
      return;
    }
    if (!applied) return;
    this.docPristine = false;
    this.next = Math.max(this.next, index + 1);
  }

  private applyReplay(r: Replay, update: Uint8Array, info: { code: number; index: number }): boolean {
    if (!this.applyRemote(this.currentDoc, update, info)) return false;
    if (r.scratch) this.applyRemote(r.scratch, update, info, true);
    return true;
  }

  // A document that misses one update is not a copy of the room. The client reports the fault,
  // leaves the room, and never pushes from this document.
  private applyRemote(doc: Y.Doc, update: Uint8Array, info: { code: number; index: number }, quiet = false): boolean {
    try {
      Y.applyUpdate(doc, update, REMOTE);
      return true;
    } catch (err) {
      if (quiet) return false;
      this.fail("update", err);
      const c = this.conn;
      if (c) {
        this.sendFrame(c, {
          type: "client-error",
          code: info.code,
          index: info.index,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
        });
        this.dropConnection(c, 1000, "document damaged", {
          code: 1000,
          action: "document-damaged",
          message: "The document is damaged in this page. Reload the page",
        });
      }
      return false;
    }
  }

  private onSynced(c: Connection, next: number): void {
    const r = this.replay;
    this.replay = null;
    this.restoring = false;
    this.next = Math.max(this.next, next);
    if (r?.mode === "diff" && r.scratch) {
      // The replay holds what the relay holds. The diff is what only the local copy holds.
      const diff = Y.encodeStateAsUpdate(this.currentDoc, Y.encodeStateVector(r.scratch));
      this.queue = [];
      if (this.canWrite) {
        if (!addsToDoc(r.scratch, diff)) {
          if (this.seedCopy.length > 0) {
            // The seed holds the copy, but only an UPDATE in the live room makes it edited.
            for (const item of this.seedCopy) this.enqueue(item.update, item.local);
          } else {
            // The relay holds all local changes, but their ACK may be lost.
            this.creditLocal(Math.max(this.next, next));
          }
        } else if (diff.length > this.maxUpdateBytes) {
          r.scratch.destroy();
          this.stopForLargeUpdate(diff.length);
          return;
        } else {
          this.enqueue(diff, this.localSeq);
        }
      }
    }
    r?.scratch?.destroy();
    this.attempt = 0;
    this.seeding = false;
    this.syncedInEpoch = true;
    this.setState("synced");
    if (this.canWrite) {
      if (this.queue.length > MAX_RESEND_FRAMES) this.queue = packUpdates(this.queue, this.maxUpdateBytes).map((p) => ({ ...p, seq: 0 }));
      // After a resume, the updates with no ACK go again, in order.
      for (const item of this.queue) if (item.seq === 0) this.sendItem(c, item);
    }
    // The awareness clock rule: the relay removed our entry with the last clock plus 1.
    if (this.connections > 1) this.bumpAwarenessClock();
    this.sendAwarenessNow();
    this.startPushCycle("synced");
    void this.pollConflictState();
  }

  private onAck(seq: number, next: number): void {
    const c = this.conn;
    if (!c || seq > c.seq) return;
    const before = this.queue.length;
    this.queue = this.queue.filter((q) => q.seq === 0 || q.seq > seq);
    this.noteEdits();
    // The relay sends the ACK after the entries of others below `next`, so the document holds all entries below it.
    this.next = Math.max(this.next, next);
    if (this.queue.length !== before && this.queue.length === 0) {
      this.seedCopy = [];
      this.creditLocal(next);
      if (this.pushWaitsForAck) {
        this.pushWaitsForAck = false;
        void this.push("ack");
      }
    }
  }

  private onStored(gen: number, pos: number): void {
    if (gen !== this.gen || pos <= this.storedPos) return;
    this.storedPos = pos;
    this.applyStored();
  }

  // Every local change so far reached the relay. `next` is the log position after the last of them.
  private creditLocal(next: number): void {
    if (this.localSeq > this.storedLocalSeq) this.ackedLocal.push({ local: this.localSeq, next });
    this.applyStored();
  }

  // A local change is stored when the stored file covers the log position after it.
  private applyStored(): void {
    if (this.ackedLocal.length === 0) return;
    const before = this.isUnsaved();
    const waiting: typeof this.ackedLocal = [];
    for (const a of this.ackedLocal) {
      if (a.next <= this.storedPos) this.storedLocalSeq = Math.max(this.storedLocalSeq, a.local);
      else waiting.push(a);
    }
    this.ackedLocal = waiting;
    if (this.isUnsaved() !== before) this.emit("state", this.status);
    this.noteEdits();
  }

  private writerHasUnstored(): boolean {
    return this.localSeq > this.storedLocalSeq;
  }

  // The host file is the only proof that content is safe: the server that holds a stored push can die with its memory.
  // A page that never held a record in this epoch cannot know that the file holds its content, so a touched page reports it.
  private unsavedForDiscard(): boolean {
    if (this.hostRecord !== null) return this.hasUnsavedContent();
    return this.staleUnsaved || this.writerHasUnstored() || (this.coveredVersion === "" && this.touched);
  }

  // The log positions of the record belong to one instance. The page keeps the fact that the host file lacked content.
  private dropRecord(): void {
    if (this.hostRecord !== null && this.hasUnsavedContent()) this.staleUnsaved = true;
    this.hostRecord = null;
  }

  private isUnsaved(): boolean {
    if (!this.canWrite || !this.pushConfigured()) return false;
    return this.writerHasUnstored() || (this.syncer && this.changeSeq !== this.pushedSeq);
  }

  // Local updates

  private onDocUpdate(update: Uint8Array, origin: unknown): void {
    if (origin === REMOTE) {
      if (this.canWrite && this.syncedInEpoch) this.touched = true;
      this.changeSeq++;
      this.markChanged();
      return;
    }
    if (this.seeding) return;
    const pristine = this.docPristine;
    this.docPristine = false;
    if (this.canWrite) this.touched = true;
    this.changeSeq++;
    this.localSeq++;
    this.localUpdates++;
    if (!this.canWrite || this.state === "closed") return;
    if (pristine && this.state !== "synced") {
      this.stopForPristineEdit();
      return;
    }
    if (update.length > this.maxUpdateBytes) {
      this.stopForLargeUpdate(update.length);
      return;
    }
    this.enqueue(update, this.localSeq);
    this.noteEdits();
    this.markChanged();
    if (this.state === "synced") this.scheduleFlush();
  }

  private enqueue(update: Uint8Array, local: number): void {
    this.queue.push({ update, seq: 0, local });
  }

  // A page that has an edit which no frame can hold must not send a part of it: a receiver would show a broken state.
  // The client sends the earlier edits, leaves the room, and keeps the document so that the user can copy it.
  private stopForLargeUpdate(bytes: number): void {
    this.fail("update", new Error(`a local update of ${bytes} bytes is above the limit of ${this.maxUpdateBytes} bytes`));
    this.clearTimer("flush");
    this.flush();
    this.stopWith({
      code: 1000,
      action: "update-too-large",
      message: `A change of ${bytes} bytes is above the limit of ${this.maxUpdateBytes} bytes for one frame`,
    }, "update too large");
  }

  // All documents of a page share one Yjs client id. A local struct in a document that has no replay yet
  // would collide with the struct of the same clock in the replay, and the copies would differ with no error.
  private stopForPristineEdit(): void {
    this.fail("update", new Error(`a local update in a document with no replay, in the state ${this.state}`));
    this.stopWith({
      code: 1000,
      action: "fatal",
      message: "The editor changed the document before the document was in sync. Reload the page",
    }, "update before sync");
  }

  private stopWith(reason: CloseReason, detail: string): void {
    const c = this.conn;
    if (c) {
      this.dropConnection(c, 1000, detail, reason);
      return;
    }
    this.cancel(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reason = reason;
    this.emit("close", reason);
    this.setState("closed");
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    const wait = Math.max(this.batchMs, this.lastFlushAt + MIN_BATCH_MS - Date.now());
    this.flushTimer = this.later(() => {
      this.flushTimer = null;
      this.flush();
    }, wait);
  }

  private flush(): void {
    const c = this.conn;
    if (!c || this.state !== "synced" || !this.canWrite) return;
    const firstUnsent = this.queue.findIndex((q) => q.seq === 0);
    if (firstUnsent < 0) return;
    const unsent = this.queue.splice(firstUnsent);
    this.queue.push(...packUpdates(unsent, this.maxUpdateBytes).map((p) => ({ ...p, seq: 0 })));
    this.lastFlushAt = Date.now();
    for (const item of this.queue) if (item.seq === 0) this.sendItem(c, item);
  }

  private sendItem(c: Connection, item: QueueItem): void {
    item.seq = c.seq + 1;
    if (this.sendFrame(c, { type: "update", gen: this.gen, seq: item.seq, update: item.update })) c.seq = item.seq;
  }

  // Seed

  private async onSeedRequest(c: Connection, gen: number): Promise<void> {
    if (!this.canWrite || gen <= this.lastSeedGen) return;
    this.lastSeedGen = gen;
    this.gen = gen;
    this.seedAbort?.abort();
    if (!this.docPristine) this.replaceDoc();
    const token = ++this.seedToken;
    const ctrl = new AbortController();
    this.seedAbort = ctrl;
    this.docPristine = false;
    this.seeding = true;
    this.setState("seeding");
    const doc = this.currentDoc;
    try {
      await this.opts.onSeed(doc, { signal: ctrl.signal, gen });
    } catch (err) {
      if (token !== this.seedToken) return;
      this.fail("seed", err);
      const status = httpStatusOf(err);
      let reason: CloseReason | undefined;
      if (status === 401) {
        reason = { code: 4000, action: "reopen-from-host", message: "The host refused the file load of the seed (401)" };
      } else if (status === 403 || status === 404 || status === 415) {
        reason = { code: 4000, action: "fatal", message: `The file cannot be loaded for the seed (${status})` };
      }
      this.dropConnection(c, 4000, "seed failed", reason);
      return;
    }
    if (token !== this.seedToken || this.conn !== c) return;
    this.seeding = false;
    const full = Y.encodeStateAsUpdate(doc);
    if (!isEmptyUpdate(full)) {
      if (full.length > this.maxUpdateBytes) {
        this.fail("seed", new Error(`the seed of ${full.length} bytes is above the limit of ${this.maxUpdateBytes} bytes`));
        this.dropConnection(c, 4000, "seed too large", {
          code: 4000,
          action: "fatal",
          message: `The document is too large to share (${full.length} bytes)`,
        });
        return;
      }
      if (!this.sendFrame(c, { type: "update", gen, seq: c.seq + 1, update: full })) return;
      c.seq++;
    }
    this.sendFrame(c, { type: "seeded", gen });
  }

  // The room continues the history of this page. The page keeps its document and sends its full state as the seed.
  // The seed update stays in the queue until its ACK: a resume sends it again, and the ACK credits the local changes.
  // A page that cannot do it closes with the code of a failed seed, so that the server asks another page.
  private onRestoreRequest(c: Connection, gen: number): void {
    if (!this.canWrite || gen <= this.lastSeedGen) return;
    const state = this.docPristine || !c.claimed || this.epoch === "" ? null : Y.encodeStateAsUpdate(this.currentDoc);
    if (state === null || state.length > this.maxUpdateBytes) {
      this.fail("restore", new Error("the page cannot be the restore seeder"));
      this.dropConnection(c, 4000, "restore refused");
      return;
    }
    // The relay takes the seed as saved when the JOIN said so. An edit made after the JOIN (an upload answer) goes again after SEEDED, so the room saves it.
    const afterClaim = c.claimedUnsaved ? [] : this.queue.filter((q) => q.seq === 0);
    this.lastSeedGen = gen;
    this.gen = gen;
    this.seedAbort?.abort();
    this.seedAbort = null;
    this.seedToken++;
    this.clearTimer("flush");
    this.dropRecord();
    this.next = 0;
    this.storedPos = 0;
    this.ackedLocal = [];
    this.restoring = true;
    this.queue = [];
    this.setState("seeding");
    if (!isEmptyUpdate(state)) {
      const item: QueueItem = { update: state, local: this.localSeq, seq: c.seq + 1 };
      this.queue.push(item);
      if (!this.sendFrame(c, { type: "update", gen, seq: item.seq, update: state })) return;
      c.seq = item.seq;
    }
    this.sendFrame(c, { type: "seeded", gen });
    this.seedCopy = afterClaim.map((item) => ({ ...item }));
    for (const item of afterClaim) this.enqueue(item.update, item.local);
  }

  // Snapshot

  private onSnapshotRequest(c: Connection, gen: number, k: number): void {
    if (!this.canWrite || gen !== this.gen || this.state !== "synced") return;
    // The state holds the local edits. The relay must hold them too, or a client that joins from the
    // snapshot would see an edit that the connected clients never get if this client dies.
    this.clearTimer("flush");
    this.flush();
    const state = Y.encodeStateAsUpdate(this.currentDoc);
    if (state.length > (this.opts.maxSnapshotBytes ?? 15 << 20)) {
      this.fail("snapshot", new Error(`the state of the document (${state.length} bytes) is above the frame limit`));
      return;
    }
    this.sendFrame(c, { type: "snapshot", gen, k, state });
  }

  // Role, events

  private onRole(syncer: boolean): void {
    if (this.syncer === syncer) return;
    this.syncer = syncer;
    this.emit("role", { syncer });
    if (syncer) this.startPushCycle("role");
    else this.clearTimer("push");
  }

  private onEventFrame(name: string, payload: string): void {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(payload);
    } catch (err) {
      this.fail("event", err);
    }
    if (name === "host-version") {
      this.recordHostVersion(parsed);
      return;
    }
    let ev: RelayEvent;
    switch (name) {
      case "conflict-state":
      case "reload-required":
      case "token-expiring":
        ev = { name, payload: parsed } as RelayEvent;
        break;
      default:
        ev = { name: "unknown", rawName: name, payload: parsed };
    }
    if (ev.name === "conflict-state") {
      this.conflictKnown = ev.payload;
      this.conflictEvents++;
    }
    if (ev.name === "token-expiring" && this.opts.userId !== undefined && ev.payload.userId !== this.opts.userId) return;
    this.emit("event", ev);
  }

  private recordHostVersion(payload: unknown): void {
    const p = payload as Partial<Record<string, unknown>> | null;
    if (
      typeof p !== "object" || p === null ||
      typeof p.version !== "string" || p.version === "" ||
      typeof p.epoch !== "string" || typeof p.instance !== "string" ||
      typeof p.coverPos !== "number" || !Number.isSafeInteger(p.coverPos) || p.coverPos < 0 ||
      typeof p.saved !== "boolean"
    ) {
      return;
    }
    if (p.epoch !== this.epoch || p.instance !== this.instance || this.docPristine || this.next < p.coverPos) return;
    this.hostRecord = { version: p.version, coverPos: p.coverPos, saved: p.saved };
    this.coveredVersion = p.version;
    this.staleUnsaved = false;
  }

  // Heartbeat

  private startHeartbeat(c: Connection): void {
    c.pingTimer = this.later(() => this.sendPing(c), this.opts.pingIntervalMs ?? 15_000);
  }

  private sendPing(c: Connection): void {
    if (this.conn !== c) return;
    this.cancel(c.pingTimer);
    c.pingTimer = null;
    c.nonce++;
    c.pendingPing = c.nonce;
    if (!this.sendFrame(c, { type: "ping", nonce: c.nonce })) return;
    this.cancel(c.pongTimer);
    const sent = c.pendingPing;
    c.pongTimer = this.later(() => {
      // One more turn of the event loop delivers a PONG that arrived during a long task.
      c.pongTimer = this.later(() => {
        c.pongTimer = null;
        if (c.pendingPing === sent) this.dropConnection(c, 1006, "pong timeout");
      }, 0);
    }, this.opts.pongTimeoutMs ?? 10_000);
  }

  private onPong(c: Connection, nonce: number): void {
    // The relay keeps few PONG frames, so only a nonce that is not older than the last PING counts.
    if (c.pendingPing === 0 || nonce < c.pendingPing) return;
    c.pendingPing = 0;
    this.cancel(c.pongTimer);
    c.pongTimer = null;
    this.cancel(c.pingTimer);
    c.pingTimer = this.later(() => this.sendPing(c), this.opts.pingIntervalMs ?? 15_000);
  }

  // Awareness

  private readonly onAwarenessUpdate = (
    change: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    if (origin === REMOTE_AWARENESS || this.destroyed) return;
    const id = this.awareness.clientID;
    if (!change.added.includes(id) && !change.updated.includes(id) && !change.removed.includes(id)) return;
    if (this.state !== "synced" || this.awarenessTimer !== null) return;
    this.awarenessTimer = this.later(() => {
      this.awarenessTimer = null;
      this.sendAwarenessNow();
    }, AWARENESS_THROTTLE_MS);
  };

  private bumpAwarenessClock(): void {
    const state = this.awareness.getLocalState();
    const meta = this.awareness.meta.get(this.awareness.clientID);
    if (state === null || !meta) return;
    meta.clock += 1;
    this.awareness.setLocalState(state);
  }

  private sendAwarenessNow(): void {
    const c = this.conn;
    if (!c || this.state !== "synced") return;
    if (!this.awareness.meta.has(this.awareness.clientID)) return;
    this.sendFrame(c, { type: "awareness", data: encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]) });
  }

  private onServerAwareness(data: Uint8Array): void {
    try {
      applyAwarenessUpdate(this.awareness, data, REMOTE_AWARENESS);
    } catch (err) {
      this.fail("awareness", err);
      const c = this.conn;
      if (c) {
        this.sendFrame(c, {
          type: "client-error",
          code: ClientErrorCode.Awareness,
          index: 0,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 1000),
        });
      }
    }
  }

  // The relay sends conflict-state when the state changes. A client that joins later, or misses the
  // event while it is offline, reads the current state over HTTP and gets the same event.
  private async pollConflictState(): Promise<void> {
    const url = this.opts.fileUrl;
    if (!url) return;
    const epoch = this.epoch;
    const events = this.conflictEvents;
    try {
      const res = await (this.opts.fetch ?? globalThis.fetch)(`${url}/conflict${this.roomQuery()}`, {
        headers: { Authorization: `Bearer ${this.opts.token}` },
      });
      if (!res.ok) return;
      const body = (await res.json()) as { inConflict?: boolean; saveStalled?: boolean; reason?: unknown };
      const payload: ConflictState = { inConflict: body.inConflict === true, saveStalled: body.saveStalled === true };
      if (typeof body.reason === "string" && body.reason !== "") payload.reason = body.reason;
      if (this.destroyed || epoch !== this.epoch || events !== this.conflictEvents) return;
      const known = this.conflictKnown;
      if (payload.inConflict === known.inConflict && payload.saveStalled === known.saveStalled && (payload.reason ?? "") === (known.reason ?? "")) return;
      this.conflictKnown = payload;
      this.emit("event", { name: "conflict-state", payload });
    } catch (err) {
      if (!this.destroyed) this.fail("conflict-poll", err);
    }
  }

  // File push

  private roomQuery(): string {
    return this.opts.fileId ? `?room=${encodeURIComponent(this.opts.fileId)}` : "";
  }

  private pushConfigured(): boolean {
    return !!this.opts.serialise && !!this.opts.fileUrl && !!this.opts.fileId;
  }

  private canPush(): boolean {
    return !this.destroyed && this.syncer && this.canWrite && this.state === "synced" && this.pushConfigured();
  }

  private get debounceMs(): number {
    return this.opts.pushDebounceMs ?? this.opts.pushIntervalMs ?? 2000;
  }

  private get maxWaitMs(): number {
    return this.opts.pushMaxWaitMs ?? this.opts.pushIntervalMs ?? 10_000;
  }

  private setPushStopped(stop: PushStop | null): void {
    if (this.pushStopped === stop) return;
    this.pushStopped = stop;
    this.emit("state", this.status);
  }

  private markChanged(): void {
    if (this.pushStopped === "file-too-large") this.setPushStopped(null);
    if (!this.canPush() || this.pushBlocked || this.pushStopped) return;
    // A retry that waits after an error keeps its delay.
    if (this.pushFailures > 0 && this.pushTimer !== null) return;
    this.armPushTimer();
  }

  // Debounce: push after a quiet time, and at the latest after the max wait since the first change that no push covers.
  private armPushTimer(): void {
    const now = Date.now();
    this.dirtySince ??= now;
    const wait = Math.max(0, Math.min(this.debounceMs, this.dirtySince + this.maxWaitMs - now));
    this.clearTimer("push");
    this.pushTimer = this.later(() => {
      this.pushTimer = null;
      void this.push("interval");
    }, wait);
  }

  // A push that reaches a new owner of the file while the socket stays on the old owner gets 409 and no RESET follows.
  private armStaleReset(): void {
    const c = this.conn;
    if (!c) return;
    this.clearTimer("stale");
    this.staleTimer = this.later(() => {
      this.staleTimer = null;
      if (this.conn === c && this.pushBlocked) this.dropConnection(c, 4000, "stale push with no reset");
    }, STALE_RESET_MS);
  }

  private setPushUnreachable(value: boolean): void {
    if (this.pushUnreachable === value) return;
    this.pushUnreachable = value;
    this.emit("state", this.status);
  }

  private resetPushFailures(): void {
    this.pushFailures = 0;
    this.pushFailingSince = null;
    this.setPushUnreachable(false);
  }

  private notePushFailure(): void {
    const now = Date.now();
    this.pushFailingSince ??= now;
    if (this.pushFailures + 1 >= PUSH_UNREACHABLE_FAILURES || now - this.pushFailingSince >= PUSH_UNREACHABLE_MS) this.setPushUnreachable(true);
  }

  private armRetryTimer(): void {
    this.pushFailures++;
    const wait = Math.min(PUSH_RETRY_MAX_MS, this.debounceMs * 2 ** (this.pushFailures - 1));
    this.clearTimer("push");
    this.pushTimer = this.later(() => {
      this.pushTimer = null;
      void this.push("retry");
    }, wait);
  }

  // The role and a new sync start with one push. The relay answers "not stored" when nobody edited.
  private startPushCycle(reason: string): void {
    if (!this.canPush() || this.pushBlocked || this.pushStopped) return;
    this.clearTimer("push");
    void this.push(reason);
  }

  // "hidden" and "unload": the page can end at once, so nothing waits for a timer or for an ACK.
  private pushAtExit(reason: "hidden" | "unload"): Promise<PushResult> {
    this.clearTimer("flush");
    this.flush();
    if (!this.canPush() || this.pushBlocked || this.pushStopped || this.changeSeq === this.pushedSeq) {
      return Promise.resolve("skipped");
    }
    if (reason === "unload") return this.send(reason, true);
    if (this.pushing) {
      this.pushAgain = true;
      return Promise.resolve("skipped");
    }
    return this.send(reason, false);
  }

  private async push(reason: string): Promise<PushResult> {
    if (!this.canPush() || this.pushBlocked || this.pushStopped) return "skipped";
    if (this.pushing) {
      this.pushAgain = true;
      return "skipped";
    }
    if (this.queue.length > 0) {
      // The relay must hold all local edits before the bytes go, or it can answer "not stored" for an edit.
      this.pushWaitsForAck = true;
      if (this.state === "synced") this.scheduleFlush();
      return "skipped";
    }
    return this.send(reason, false);
  }

  // The wait of `beforePush` ends before the position and the document are read. The push at "unload" does not wait.
  private async send(reason: string, own: boolean): Promise<PushResult> {
    const wait = reason === "unload" ? null : this.opts.beforePush?.();
    if (!wait) return this.sendNow(reason, own);
    this.pushing = true;
    try {
      await wait;
    } catch {
      // The wait only delays the push.
    } finally {
      this.pushing = false;
    }
    if (!this.canPush() || this.pushBlocked || this.pushStopped) return "skipped";
    return this.sendNow(reason, own);
  }

  // `own` is a request that runs beside a push in flight (the push at "unload"). The position, `covering`, and the call of
  // `serialise` happen in one synchronous step: the file is the document at that position.
  private async sendNow(reason: string, own: boolean): Promise<PushResult> {
    if (!own) this.pushing = true;
    const exit = reason === "hidden" || reason === "unload";
    const epoch = this.epoch;
    const seqAtStart = this.changeSeq;
    const localAtStart = this.localSeq;
    // The document holds all entries below `next`. It can hold more, so the position is a safe lower bound.
    const pos = this.next;
    const startedAt = Date.now();
    // A push that starts with an update that has no ACK can miss it: a 202 or a 204 does not prove that it is saved.
    const covering = this.queue.length === 0;
    if (!covering) this.pushWaitsForAck = true;
    this.dirtySince = null;
    let result: PushResult = "error";
    let status: number | undefined;
    let sent = false;
    try {
      const bytes = await this.opts.serialise!();
      if (bytes === null) {
        result = "skipped";
        this.noteNothingToSerialise(epoch, seqAtStart, localAtStart);
      } else if (this.destroyed || epoch !== this.epoch || !this.canPush()) {
        result = "skipped";
      } else {
        const url = this.pushUrl(reason, epoch, pos, covering);
        const doFetch = this.opts.fetch ?? globalThis.fetch;
        sent = true;
        const res = await doFetch(url, {
          method: "PUT",
          headers: { Authorization: `Bearer ${this.opts.token}`, "Content-Type": "application/octet-stream" },
          body: bytes as BodyInit,
          keepalive: exit && bytes.length <= KEEPALIVE_MAX_BYTES,
        });
        status = res.status;
        const code = errorCodeOf(await readErrorBody(res));
        result = pushOutcomeOf(res.status, code, epoch !== this.epoch);
        this.applyPushOutcome(result, res.status, code, pos);
      }
    } catch (err) {
      this.fail("push", err);
      if (sent) this.notePushFailure();
    } finally {
      if (!own) this.pushing = false;
    }
    this.noteCoveredPush(result, covering, seqAtStart, startedAt);
    this.emit("push", { result, status, reason });
    if (this.destroyed) return result;
    const again = this.pushAgain;
    this.pushAgain = false;
    this.planNextPush(result, again);
    return result;
  }

  private noteNothingToSerialise(epoch: string, seqAtStart: number, localAtStart: number): void {
    if (epoch !== this.epoch) return;
    this.pushedSeq = Math.max(this.pushedSeq, seqAtStart);
    this.storedLocalSeq = Math.max(this.storedLocalSeq, localAtStart);
  }

  private pushUrl(reason: string, epoch: string, pos: number, covering: boolean): string {
    const n = ++this.pushCounter;
    const exitFlag = reason === "unload" ? "&exit=1" : "";
    const fullFlag = covering ? "&full=1" : "";
    return `${this.opts.fileUrl}?room=${encodeURIComponent(this.opts.fileId!)}&epoch=${encodeURIComponent(epoch)}&pos=${pos}&n=${n}${fullFlag}${exitFlag}`;
  }

  private applyPushOutcome(result: PushResult, status: number, code: string | undefined, pos: number): void {
    if (result === "skipped") return;
    if (result === "error") {
      this.fail("push", new Error(`PUT /api/file answered ${status}${code ? ` ${code}` : ""}`));
      const stop = PUSH_STOP_BY_STATUS[status];
      if (stop) {
        this.resetPushFailures();
        this.setPushStopped(stop);
      } else {
        this.notePushFailure();
      }
      return;
    }
    this.resetPushFailures();
    if (result === "stored") {
      this.storedPos = Math.max(this.storedPos, pos);
      this.applyStored();
    } else if (result === "stale") {
      this.pushBlocked = true;
      this.armStaleReset();
      this.emit("state", this.status);
    }
  }

  private noteCoveredPush(result: PushResult, covering: boolean, seqAtStart: number, startedAt: number): void {
    if ((result === "stored" || result === "not-stored") && covering) {
      this.pushedSeq = Math.max(this.pushedSeq, seqAtStart);
    }
    if (this.changeSeq !== this.pushedSeq && this.dirtySince === null) this.dirtySince = startedAt;
  }

  private planNextPush(result: PushResult, again: boolean): void {
    // A back-off timer from an earlier failure has no work after a push that covers all changes.
    if ((result === "stored" || result === "superseded" || result === "not-stored") && this.changeSeq === this.pushedSeq) this.clearTimer("push");
    if (this.canPush() && !this.pushBlocked && !this.pushStopped) {
      // After an error, a change of the document must not skip the back-off.
      if (result === "error") this.armRetryTimer();
      else if (again) void this.push("again");
      else if (this.changeSeq !== this.pushedSeq && this.pushTimer === null) this.armPushTimer();
    }
  }
}
