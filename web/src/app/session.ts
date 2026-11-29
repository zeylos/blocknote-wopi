import type { BlockNoteEditor } from "@blocknote/core";
import * as Y from "yjs";
import { imageLimitsOf, type LaunchConfig } from "../config";
import type { CheckResult, ParseResult, Profile, ProfileBlock } from "../profiles";
import { DEFAULT_MAX_UPDATE_BYTES, RelayClient, SeedLoadError, attachBrowserHooks, errorCodeOf, fileUrl, readErrorBody, relayUrl, type CloseReason, type ConflictState, type RelayStatus } from "../relay";
import { AssetClient, type ImageNotice } from "./assets";
import { storesAssets } from "./features";
import { createReuploader, type Reuploader } from "./reupload";
import { userColour } from "./colour";
import type { PasteNotice } from "./pasteHandler";
import { DEFAULT_PARSE_TIMEOUT_MS, parseInWorker } from "./parse/parse-in-worker";
import { ACCEPTED_KEY, CHECK_KEY, META_NAME, REFUSED_KEY, acceptanceOf, checkOf, isLocked, refusalOf, seedDocument, serialiseDocument, serialiseWithBlocks, type Acceptance } from "./model";
import { brokenInSaved } from "./pasteLimits";

/** The time between a kept file and the run that sends it, so that the block names the file first. */
const KEPT_RUN_DELAY_MS = 1000;
/** The close code of a room that moves to another replica: HTTP works while the page reconnects. */
const ROOM_MOVED_CODE = 4421;

export interface ShellUser {
  id: string;
  name: string;
  colour: string;
}

/** The text of a document that the page discarded while it held changes that no push stored. */
export interface DiscardedVersion {
  id: number;
  /** Null when the page cannot serialise the document. */
  text: string | null;
}

export interface LocalRefusal {
  code: string;
  /** The file text as the page loaded it, or null when the server refused the file and the page has no text to show. */
  text: string | null;
}

/** What the check at open says about the current document. */
export interface CheckState {
  /** The result that the seeder stored, or null for a file with no change. */
  result: CheckResult | null;
  /** The writer that chose "Edit anyway", or null. */
  accepted: Acceptance | null;
  /** True when the document is read-only for each user because of the check. */
  locked: boolean;
  /** True when this user closed the notice of a mild change or of the choice of another writer. */
  noticeClosed: boolean;
}

export interface ShellSnapshot {
  status: RelayStatus;
  doc: Y.Doc;
  /** Changes when the client replaces its document. Key the editor with it. */
  docId: number;
  /** True when the current document has reached the state `synced` at least once. */
  ready: boolean;
  /** The refusal code that the seeder wrote into the document, or null. */
  refusal: string | null;
  /**
   * Set when this page cannot convert the file (a slow machine or a failed worker). The page has left the room
   * and shows the file text as local state. Other users are not affected.
   */
  localRefusal: LocalRefusal | null;
  check: CheckState;
  /** The other users of the room. */
  users: readonly ShellUser[];
  reloadRequired: boolean;
  tokenExpiring: boolean;
  conflict: ConflictState;
  seedFailed: boolean;
  /** The HTTP status of the failed load of the file, or null. */
  seedStatus: number | null;
  /**
   * Set while this page is the syncer, the room has a change to save, and the file of that change is one that the open
   * path would refuse (above `profile.maxBytes`, or refused by the parse). The page does not push it.
   */
  saveRefused: SaveRefusal | null;
  /** True after a paste or a drop removed an image or another medium, until the user closes the notice. */
  mediaDropped: boolean;
  /** Set after a paste that lost its format or went in at all, until the user closes the notice. */
  pasteNotice: PasteNotice | null;
  /** Set after an image upload failed or a paste dropped an image, until the user closes the notice. */
  imageNotice: ImageNotice | null;
  /** The value for the `{name}` of the image notice, or null. */
  imageNoticeDetail: string | null;
  /** Unsaved versions that the user has not closed yet, the oldest first. */
  discarded: readonly DiscardedVersion[];
  close: CloseReason | null;
}

export type Config = Required<Pick<LaunchConfig, "fileId" | "fileName" | "editor" | "userId" | "userName" | "canWrite" | "sessionToken" | "apiBase" | "wsPath">> & Pick<LaunchConfig, "testHooks" | "maxImageBytes" | "maxImagePixels">;

export interface Session {
  readonly client: RelayClient;
  /** The images of the file, for a profile that stores images. */
  readonly assets: AssetClient | undefined;
  subscribe(listener: () => void): () => void;
  getSnapshot(): ShellSnapshot;
  /** `overwrite` keeps the version of this editor. Otherwise the editor loads the version of the host. */
  resolveConflict(overwrite: boolean): Promise<boolean>;
  /** The text that the shared document gives now, or null when it cannot give one. */
  currentText(): string | null;
  dismissDiscarded(id: number): void;
  /** A writer allows the edit of a file that the check made read-only. The choice goes into the shared document for each user. */
  acceptChanges(): void;
  dismissCheckNotice(): void;
  reportMediaDropped(): void;
  dismissMediaNotice(): void;
  reportPasteNotice(notice: PasteNotice): void;
  dismissPasteNotice(): void;
  reportImageNotice(notice: ImageNotice, detail?: string): void;
  dismissImageNotice(): void;
  destroy(): void;
}

/** Timing values that the browser tests shorten. The page reads `window.__BLOCKNOTE_WOPI_TUNING` only when the configuration has `testHooks`. */
export interface Tuning {
  pushIntervalMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  backoff?: { minMs?: number; maxMs?: number; delayedMs?: number };
  /** The time that the parse worker has to answer. */
  parseTimeoutMs?: number;
  /** Replaces `profile.maxBytes` for the limit of a save. */
  maxBytes?: number;
  /** Replaces the frame limit of the relay client, in bytes. A seed above it makes the room refuse the file. */
  maxUpdateBytes?: number;
  /** Replace the wait between two tries of a media upload, and the count of the tries. */
  uploadRetryWaitMs?: number;
  uploadTries?: number;
  /** Replaces the quiet time of the early check. A very large value turns the early check off. */
  earlyQuietMs?: number;
}

declare global {
  interface Window {
    /** Set only when the configuration has `testHooks`. The browser tests read it. */
    __blocknoteWopi?: { client: RelayClient; editor?: BlockNoteEditor; gate?: () => GateState };
    __BLOCKNOTE_WOPI_TUNING?: Tuning;
  }
}

/** What the save gate knows. `verdictVersion` is the version of the newest verdict, and the verdict is current when it equals `docVersion`. */
export interface GateState {
  docVersion: number;
  verdictVersion: number | null;
}

export function fetchFileBytes(config: Config, signal?: AbortSignal): Promise<Uint8Array> {
  const url = `${fileUrl(location.origin, config.apiBase)}?room=${encodeURIComponent(config.fileId)}`;
  return fetch(url, { headers: { Authorization: `Bearer ${config.sessionToken}` }, signal }).then(async (res) => {
    if (!res.ok) throw new SeedLoadError(res.status, `GET ${url} answered ${res.status}`, errorCodeOf(await readErrorBody(res)));
    return new Uint8Array(await res.arrayBuffer());
  });
}

const statusOf = (error: unknown): number | null => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
};

/**
 * The code of an answer of `GET /api/file` that refuses the file for this page and for every page: a bad archive (422) or a
 * file that another editor holds (409). The page shows a message and never seeds. Another error keeps the retry of the client.
 */
export function fileRefusalCode(error: unknown): string | null {
  if (!(error instanceof SeedLoadError) || error.code === undefined) return null;
  if (error.status === 422 && /^docs-(invalid|newer|too-large)$/.test(error.code)) return error.code;
  if (error.status === 409 && error.code === "editor-mismatch") return error.code;
  return null;
}

const decodeText = (bytes: Uint8Array): string => new TextDecoder("utf-8").decode(bytes);

/** A refusal that depends on this page and not on the file: another client can parse the same file. */
const PAGE_REFUSALS: ReadonlySet<string> = new Set(["too-slow", "internal"]);

/** The server gives a seed to another client after `SeedTimeout` (90 s) with no `UPDATE`. The parse must end before. */
const PARSE_TIMEOUT_MS = DEFAULT_PARSE_TIMEOUT_MS;

function sameUsers(a: readonly ShellUser[], b: readonly ShellUser[]): boolean {
  return a.length === b.length && a.every((u, i) => u.id === b[i]!.id && u.name === b[i]!.name);
}

/** Why the page does not push a file. The code is a refusal code of the profile, and the message is its English detail. */
export interface SaveRefusal {
  code: string;
  message: string;
}

/** Thrown by the serialiser when the open path would refuse the file. The relay client counts it as a failed push and tries again later. */
export class SaveRefused extends Error {
  constructor(readonly refusal: SaveRefusal) {
    super(refusal.message);
  }
}

/** What the page knows about the bytes of one version of one document. `verdict` is set when the parse has answered. */
interface SaveEntry {
  doc: Y.Doc;
  version: number;
  bytes: Uint8Array | null;
  blocks: ProfileBlock[] | null;
  verdict?: { refusal: SaveRefusal | null };
  pending?: Promise<Uint8Array>;
}

/** Thrown by the serialiser when the document changed during the parse. The relay client counts it as a failed push and tries again. */
export class SaveCancelled extends Error {
  constructor() {
    super("The document changed during the check of the file.");
  }
}

const EARLY_MIN_MS = 300;
const EARLY_MAX_MS = 2000;

/** The quiet time before the early check of a document: ten times the last serialise on the main thread, from 300 ms to 2 s. */
export const quietTimeMs = (serialiseMs: number | null): number =>
  serialiseMs === null ? EARLY_MIN_MS : Math.min(EARLY_MAX_MS, Math.max(EARLY_MIN_MS, 10 * serialiseMs));

/** Starts the parse of the file bytes. The default runs in a worker with a time limit. */
export type ParseFile = (profile: Profile, bytes: Uint8Array, options: { timeoutMs: number; signal: AbortSignal; check?: boolean }) => Promise<ParseResult>;

export const parseFile: ParseFile = (profile, bytes, options) => parseInWorker(profile.id, bytes, options);

/**
 * The relay refuses a seed above the frame limit, and each writer would fail in turn. The room refuses the file instead,
 * as for a file that the parse refuses: every user sees the text, and nobody writes. A seed that throws gets the same refusal, with the code `invalid`.
 */
export function seedWithinLimit(profile: Profile, doc: Y.Doc, result: ParseResult, limit: number): void {
  if (!result.ok) return seedDocument(profile, doc, result);
  const probe = new Y.Doc();
  try {
    seedDocument(profile, probe, result);
  } catch (error) {
    // Blocks that the parse accepts and the editor cannot load would make each writer fail and read the file again.
    probe.destroy();
    const message = `The editor cannot load the document: ${error instanceof Error ? error.message : String(error)}`;
    return seedDocument(profile, doc, { ok: false, error: { code: "invalid", message } });
  }
  const state = Y.encodeStateAsUpdate(probe);
  probe.destroy();
  if (state.length <= limit) return Y.applyUpdate(doc, state);
  const message = `The document is too large for the editor: its shared state has ${state.length} bytes and the limit is ${limit} bytes.`;
  seedDocument(profile, doc, { ok: false, error: { code: "too-complex", message } });
}

export function tuningOf(config: Config): Tuning | undefined {
  return config.testHooks === true ? window.__BLOCKNOTE_WOPI_TUNING : undefined;
}

export function parseTimeoutOf(config: Config): number {
  return tuningOf(config)?.parseTimeoutMs ?? PARSE_TIMEOUT_MS;
}

export function createSession(config: Config, profile: Profile, parse: ParseFile = parseFile): Session {
  const testHooks = config.testHooks === true;
  const tuning = tuningOf(config);
  const frameLimit = tuning?.maxUpdateBytes ?? DEFAULT_MAX_UPDATE_BYTES;
  const client: RelayClient = new RelayClient({
    ...tuning,
    url: relayUrl(location.origin, config.wsPath, config.fileId),
    token: config.sessionToken,
    editor: profile.editor,
    schema: profile.schemaVersion,
    fileId: config.fileId,
    fileUrl: fileUrl(location.origin, config.apiBase),
    userId: config.userId,
    onSeed: async (doc, { signal }) => {
      let bytes: Uint8Array;
      try {
        bytes = await fetchFileBytes(config, signal);
      } catch (error) {
        const code = fileRefusalCode(error);
        if (code === null) throw error;
        localRefusal = { code, text: null };
        client.destroy();
        return;
      }
      signal.throwIfAborted();
      const result = await parse(profile, bytes, { timeoutMs: parseTimeoutOf(config), signal, check: profile.check !== undefined });
      signal.throwIfAborted();
      if (!result.ok && PAGE_REFUSALS.has(result.error.code)) {
        // The relay has no call to fail a seed and not reconnect. A throw would close with 4000 and the page would join again.
        localRefusal = { code: result.error.code, text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) };
        client.destroy();
        return;
      }
      seedWithinLimit(profile, doc, result, frameLimit);
    },
    // A file push must not run before the upload again of the images: a room that the server restored lost them, and a save
    // that comes first would write an archive without them. The wait ends before the client reads the log position, so that
    // the file and the position are one snapshot. A push at page close does not wait.
    beforePush: () => reuploader?.pending(),
    serialise: () => gate(),
  });
  const maxBytes = tuning?.maxBytes ?? profile.maxBytes;
  const debounceMs = tuning?.pushIntervalMs ?? 2000;
  const maxWaitMs = tuning?.pushIntervalMs ?? 10_000;
  let saveRefused: SaveRefusal | null = null;
  let docVersion = 0;
  let cache: SaveEntry | null = null;
  let exiting = false;
  let reuploader: Reuploader | null = null;
  let newestVerdict: { version: number; refusal: SaveRefusal | null } | null = null;
  let lastSerialiseMs: number | null = null;
  let earlyTimer: ReturnType<typeof setTimeout> | null = null;
  let earlyAgain = false;
  let parsing = 0;
  const abort = new AbortController();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let firstChangeAt: number | null = null;

  const textOf = (doc: Y.Doc): string | null => {
    try {
      const bytes = serialiseDocument(profile, doc);
      return bytes === null ? null : decodeText(bytes);
    } catch (error) {
      console.error("serialise:", error);
      return null;
    }
  };

  const listeners = new Set<() => void>();
  let docId = 1;
  let readyDoc: Y.Doc | null = null;
  let users: readonly ShellUser[] = [];
  let reloadRequired = false;
  let tokenExpiring = false;
  let seedFailed = false;
  let seedStatus: number | null = null;
  let discarded: readonly DiscardedVersion[] = [];
  let discardedId = 0;
  let conflict: ConflictState = { inConflict: false, saveStalled: false };
  let refusal: string | null = null;
  let localRefusal: LocalRefusal | null = null;
  let noticeClosed = false;
  let mediaDropped = false;
  let pasteNotice: PasteNotice | null = null;
  let imageNotice: ImageNotice | null = null;
  let imageNoticeDetail: string | null = null;
  const assets = storesAssets(profile.features)
    ? new AssetClient({ origin: location.origin, apiBase: config.apiBase, fileId: config.fileId, token: config.sessionToken, connected: () => client.status.state === "synced", retryWaitMs: tuningOf(config)?.uploadRetryWaitMs, uploadTries: tuningOf(config)?.uploadTries, ...imageLimitsOf(config) })
    : undefined;
  let observed: Y.Map<string> | null = null;
  let snapshot: ShellSnapshot;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const onMeta = (event: Y.YMapEvent<string>) => {
    if (event.keysChanged.has(REFUSED_KEY) || event.keysChanged.has(CHECK_KEY) || event.keysChanged.has(ACCEPTED_KEY)) refresh();
  };
  const observeMeta = () => {
    observed?.unobserve(onMeta);
    observed = client.doc.getMap<string>(META_NAME);
    observed.observe(onMeta);
  };
  // The state follows the last verdict of this syncer. A page that is not the syncer, and a new document, have no verdict.
  const setSaveRefused = (value: SaveRefusal | null) => {
    if (saveRefused?.code === value?.code && saveRefused?.message === value?.message) return;
    saveRefused = value;
    // After a refusal that ends, an unsaved edit keeps its retry: the client back-off can be 60 s.
    if (!value && !client.status.unsaved) clearRetry();
    refreshSoon();
  };
  const entryOf = (doc: Y.Doc): SaveEntry => {
    if (cache?.doc === doc && cache.version === docVersion) return cache;
    const start = performance.now();
    const made = serialiseWithBlocks(profile, doc);
    lastSerialiseMs = performance.now() - start;
    return (cache = { doc, version: docVersion, bytes: made?.bytes ?? null, blocks: made?.blocks ?? null });
  };
  // Returns true when no newer verdict exists. Only such a verdict can change the visible state.
  const record = (entry: SaveEntry, refusal: SaveRefusal | null): boolean => {
    entry.verdict = { refusal };
    if (newestVerdict && entry.version < newestVerdict.version) return false;
    newestVerdict = { version: entry.version, refusal };
    return true;
  };
  const refuseSave = (entry: SaveEntry, refusal: SaveRefusal): SaveRefused => {
    if (record(entry, refusal)) {
      setSaveRefused(refusal);
      // The document changed while the parse ran, so no edit will arm the timer for the new version.
      if (entry.version !== docVersion) armRetry();
    }
    return new SaveRefused(refusal);
  };
  const answerOf = (entry: SaveEntry): Uint8Array => {
    const { refusal } = entry.verdict!;
    if (refusal) throw refuseSave(entry, refusal);
    if (record(entry, null)) setSaveRefused(null);
    return entry.bytes!;
  };
  async function verify(entry: SaveEntry, bytes: Uint8Array): Promise<Uint8Array> {
    parsing++;
    try {
      const result = await parse(profile, bytes, { timeoutMs: parseTimeoutOf(config), signal: abort.signal, check: false });
      if (entry.doc !== client.doc) {
        entry.pending = undefined;
        throw new SaveCancelled();
      }
      // A slow or failed worker says nothing about the file, so the page pushes it as it did before the gate.
      const pageRefusal = !result.ok && PAGE_REFUSALS.has(result.error.code);
      if (pageRefusal) console.warn(`The page pushes the file with no check, because the check ended with "${result.error.code}".`);
      record(entry, result.ok || pageRefusal ? null : result.error);
      return answerOf(entry);
    } finally {
      parsing--;
      if (parsing === 0 && earlyAgain) {
        earlyAgain = false;
        armEarly();
      }
    }
  }
  const holdsInline = (type: string): boolean => (profile.schema.blockSchema as Record<string, { content?: string }>)[type]?.content === "inline";
  // The page cannot wait for a worker at page close. This count is a last filter for a file with no verdict.
  const estimateRefusal = (blocks: ProfileBlock[]): SaveRefusal | null => {
    const broken = brokenInSaved(blocks as never, profile.features, profile.limits, holdsInline, profile.paste === "plain");
    if (!broken) return null;
    // The notice of a plain text profile names lines, as the refusal of its own parse does.
    if (broken === "blocks" && profile.paste === "plain") return { code: "too-complex", message: `The file has more than ${profile.limits.maxBlocks} lines.` };
    return { code: "too-complex", message: `The document would break the limit "${broken}".` };
  };
  const exitAnswer = (entry: SaveEntry): Uint8Array => {
    if (newestVerdict?.refusal) throw new SaveRefused(newestVerdict.refusal);
    const refusal = estimateRefusal(entry.blocks!);
    if (refusal) throw new SaveRefused(refusal);
    return entry.bytes!;
  };
  function gate(): Uint8Array | null | Promise<Uint8Array> {
    const entry = entryOf(client.doc);
    const { bytes } = entry;
    if (bytes === null) {
      setSaveRefused(null);
      return null;
    }
    // The first push of a syncer runs with no edit. The server answers 202, so the limits do not matter.
    const unsaved = client.status.unsaved;
    if (bytes.length > maxBytes) {
      if (!unsaved) {
        setSaveRefused(null);
        return null;
      }
      throw refuseSave(entry, { code: "too-large", message: `The file has ${bytes.length} bytes. The limit is ${maxBytes} bytes.` });
    }
    if (!unsaved) {
      setSaveRefused(null);
      return bytes;
    }
    if (entry.verdict) return answerOf(entry);
    if (exiting) return exitAnswer(entry);
    return (entry.pending ??= verify(entry, bytes));
  }
  const armEarly = () => {
    if (destroyed || !client.status.syncer) return;
    if (earlyTimer !== null) clearTimeout(earlyTimer);
    earlyTimer = setTimeout(runEarly, tuning?.earlyQuietMs ?? quietTimeMs(lastSerialiseMs));
  };
  // The early check starts the verdict for the current version, so that a page close finds it. It never pushes.
  function runEarly(): void {
    earlyTimer = null;
    const status = client.status;
    if (destroyed || !status.syncer || !status.unsaved || status.state !== "synced" || status.pushBlocked || status.pushStopped) return;
    if (parsing > 0) {
      earlyAgain = true;
      return;
    }
    try {
      const out = gate();
      if (out instanceof Promise) out.catch(() => undefined);
    } catch (error) {
      if (!(error instanceof SaveRefused)) console.error("early check:", error);
    }
  }
  const clearRetry = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    firstChangeAt = null;
  };
  // The client keeps the back-off of a failed push, and an edit does not shorten it. While the file is too large, one
  // push attempt after the usual quiet time lets the client serialise one time, and it pushes when the file fits.
  const armRetry = () => {
    const now = Date.now();
    firstChangeAt ??= now;
    const wait = Math.max(0, Math.min(debounceMs, firstChangeAt + maxWaitMs - now));
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      clearRetry();
      if (!destroyed && client.status.unsaved) void client.pushNow("shrunk");
    }, wait);
  };
  const onDocUpdate = () => {
    docVersion++;
    refreshSoon();
    if (saveRefused) armRetry();
    armEarly();
  };
  let updateDoc: Y.Doc | null = null;
  const watchDoc = () => {
    updateDoc?.off("update", onDocUpdate);
    updateDoc = client.doc;
    updateDoc.on("update", onDocUpdate);
    observeMeta();
  };

  const readUsers = (): ShellUser[] => {
    const seen = new Map<string, ShellUser>();
    for (const [clientId, state] of client.awareness.getStates()) {
      if (clientId === client.awareness.clientID) continue;
      const user = (state as { user?: { id?: string; name?: string } }).user;
      if (!user?.name) continue;
      const id = user.id ?? user.name;
      if (id === config.userId || seen.has(id)) continue;
      seen.set(id, { id, name: user.name, colour: userColour(id) });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };

  const build = (): ShellSnapshot => {
    const status = client.status;
    if (!status.syncer) {
      saveRefused = null;
      newestVerdict = null;
    }
    refusal = refusalOf(client.doc);
    return {
      status,
      doc: client.doc,
      docId,
      ready: readyDoc === client.doc,
      refusal,
      localRefusal,
      check: { result: checkOf(client.doc), accepted: acceptanceOf(client.doc), locked: isLocked(client.doc), noticeClosed },
      users,
      reloadRequired,
      tokenExpiring,
      conflict,
      seedFailed,
      seedStatus,
      saveRefused,
      mediaDropped,
      pasteNotice,
      imageNotice,
      imageNoticeDetail,
      discarded,
      close: status.reason,
    };
  };

  function refresh(): void {
    if (destroyed) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    snapshot = build();
    for (const listener of [...listeners]) listener();
  }

  // Document changes come in bursts. The status bar needs no more than a few updates each second.
  function refreshSoon(): void {
    if (timer !== null || destroyed) return;
    timer = setTimeout(refresh, 150);
  }

  watchDoc();
  snapshot = build();

  client.on("state", (status) => {
    if (status.state === "synced") {
      readyDoc = client.doc;
      reloadRequired = false;
      seedFailed = false;
      seedStatus = null;
    }
    refresh();
  });
  // The first `synced` of the page starts nothing. A later `synced` after a lost connection or a new document sends the lost uploads again.
  if (assets) {
    const reupload = createReuploader({ assets, getDoc: () => client.doc, canWrite: () => client.status.canWrite });
    reuploader = reupload;
    // A file that an upload kept after its last try is in no block yet. When the connection is up, no reconnect follows, so a run starts after the block names the file.
    assets.onKeptLate(() => {
      if (client.status.state !== "synced") return;
      setTimeout(() => {
        if (!destroyed) void reupload.run();
      }, KEPT_RUN_DELAY_MS);
    });
    let wasSynced = false;
    let left = false;
    let leftAt = 0;
    let joinMode: string = "fresh";
    client.on("join", (join) => (joinMode = join.mode));
    const markLeft = () => {
      if (!wasSynced || left) return;
      left = true;
      leftAt = Date.now();
    };
    client.on("state", (status) => {
      if (status.state !== "synced") markLeft();
      else if (left) {
        left = false;
        // The relay resumed the same room, or the room moved while HTTP works: the uploads in flight are healthy and stay.
        if (joinMode !== "resume" && status.reason?.code !== ROOM_MOVED_CODE) assets.restartUploads(leftAt);
        void reupload.run();
      } else wasSynced = true;
    });
    client.on("doc", markLeft);
  }
  client.on("doc", ({ previous, discardedChanges }) => {
    docId++;
    noticeClosed = false;
    saveRefused = null;
    cache = null;
    newestVerdict = null;
    earlyAgain = false;
    clearRetry();
    watchDoc();
    if (discardedChanges) {
      discarded = [...discarded, { id: ++discardedId, text: textOf(previous) }];
      previous.destroy();
    }
    refresh();
  });
  client.on("push", () => refresh());
  client.on("role", () => refresh());
  client.on("error", ({ source, error }) => {
    if (!(error instanceof SaveRefused || error instanceof SaveCancelled)) console.error(`relay ${source}:`, error);
    if (source === "seed") {
      seedFailed = true;
      seedStatus = statusOf(error);
      refresh();
    }
  });
  client.on("event", (event) => {
    if (event.name === "conflict-state") {
      const { inConflict, saveStalled, reason } = event.payload;
      conflict = { inConflict, saveStalled, ...(typeof reason === "string" && reason !== "" ? { reason } : {}) };
    } else if (event.name === "reload-required") reloadRequired = true;
    else if (event.name === "token-expiring") tokenExpiring = true;
    else return;
    refresh();
  });
  const onAwareness = () => {
    const next = readUsers();
    if (sameUsers(users, next)) return;
    users = next;
    refresh();
  };
  client.awareness.on("change", onAwareness);

  // The relay client calls `serialise` in the same tick as `pushNow`, so a flag around the call marks a push at page close.
  // A hidden page still runs, so its push takes the normal path with the check.
  const pushNow = client.pushNow.bind(client);
  client.pushNow = (reason) => {
    if (reason !== "unload") return pushNow(reason);
    exiting = true;
    try {
      return pushNow(reason);
    } finally {
      exiting = false;
    }
  };
  const detachHooks = attachBrowserHooks(client);
  if (testHooks) window.__blocknoteWopi = { client, gate: () => ({ docVersion, verdictVersion: newestVerdict?.version ?? null }) };
  client.connect();

  return {
    client,
    assets,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    async resolveConflict(overwrite) {
      try {
        const res = await fetch(`${fileUrl(location.origin, config.apiBase)}/conflict/resolve?room=${encodeURIComponent(config.fileId)}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${config.sessionToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ overwrite }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    currentText: () => textOf(client.doc),
    dismissDiscarded(id) {
      discarded = discarded.filter((d) => d.id !== id);
      refresh();
    },
    acceptChanges() {
      const doc = client.doc;
      if (!client.status.editable || !isLocked(doc)) return;
      doc.getMap<string>(META_NAME).set(ACCEPTED_KEY, JSON.stringify({ id: config.userId, name: config.userName } satisfies Acceptance));
    },
    dismissCheckNotice() {
      noticeClosed = true;
      refresh();
    },
    reportMediaDropped() {
      if (mediaDropped) return;
      mediaDropped = true;
      refresh();
    },
    dismissMediaNotice() {
      mediaDropped = false;
      refresh();
    },
    reportPasteNotice(notice) {
      if (pasteNotice === notice) return;
      pasteNotice = notice;
      refresh();
    },
    dismissPasteNotice() {
      pasteNotice = null;
      refresh();
    },
    reportImageNotice(notice, detail) {
      if (imageNotice === notice && imageNoticeDetail === (detail ?? null)) return;
      imageNotice = notice;
      imageNoticeDetail = detail ?? null;
      refresh();
    },
    dismissImageNotice() {
      imageNotice = null;
      imageNoticeDetail = null;
      refresh();
    },
    destroy() {
      if (destroyed) return;
      detachHooks();
      client.awareness.off("change", onAwareness);
      observed?.unobserve(onMeta);
      updateDoc?.off("update", onDocUpdate);
      if (timer !== null) clearTimeout(timer);
      clearRetry();
      if (earlyTimer !== null) clearTimeout(earlyTimer);
      destroyed = true;
      abort.abort();
      client.destroy();
      assets?.dispose();
      listeners.clear();
      if (window.__blocknoteWopi?.client === client) delete window.__blocknoteWopi;
    },
  };
}
