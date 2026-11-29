import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

/** Frame type numbers of docs/PROTOCOL.md section 4. */
export const FrameType = {
  Join: 1,
  Update: 2,
  Awareness: 3,
  Seeded: 4,
  Snapshot: 5,
  Ping: 6,
  ClientError: 7,
  Welcome: 32,
  Reset: 33,
  State: 34,
  Entry: 35,
  Synced: 36,
  Ack: 37,
  ServerAwareness: 38,
  SeedRequest: 39,
  SnapshotRequest: 40,
  Role: 41,
  Event: 42,
  Pong: 43,
  Stored: 44,
} as const;

export const PROTOCOL_VERSION = 1;

/** Values of the `state` field of WELCOME and RESET. */
export const RoomWireState = { Solo: 0, Waiting: 1, Live: 2 } as const;

/** Values of the `code` field of CLIENT_ERROR. */
export const ClientErrorCode = { Entry: 1, State: 2, Awareness: 3 } as const;

export interface JoinFrame {
  type: "join";
  version: number;
  token: string;
  editor: string;
  schema: number;
  epoch: string;
  instance: string;
  next: number;
  /** The connection counter of the page: 1 for its first socket, raised by 1 for each new socket. */
  counter: number;
  /** The host version that the page covers, or an empty string. The server restores a room from the page only with a version. */
  hostVersion: string;
  /** True when the page can hold content that the host file lacks. */
  unsaved: boolean;
}
export interface UpdateFrame {
  type: "update";
  gen: number;
  seq: number;
  update: Uint8Array;
}
export interface AwarenessFrame {
  type: "awareness";
  data: Uint8Array;
}
export interface SeededFrame {
  type: "seeded";
  gen: number;
}
export interface SnapshotFrame {
  type: "snapshot";
  gen: number;
  k: number;
  state: Uint8Array;
}
export interface PingFrame {
  type: "ping";
  nonce: number;
}
export interface ClientErrorFrame {
  type: "client-error";
  code: number;
  index: number;
  message: string;
}
export type ClientFrame =
  | JoinFrame
  | UpdateFrame
  | AwarenessFrame
  | SeededFrame
  | SnapshotFrame
  | PingFrame
  | ClientErrorFrame;

export interface WelcomeFrame {
  type: "welcome";
  canWrite: boolean;
  instance: string;
  gen: number;
  epoch: string;
  state: number;
  resume: boolean;
  /** The log position of the stored file in this history. 0 when none is stored. */
  stored: number;
  /** True when the room continues the history of the page and this page is the restore seeder. */
  restore: boolean;
}
export interface ResetFrame {
  type: "reset";
  gen: number;
  epoch: string;
  state: number;
}
export interface StateFrame {
  type: "state";
  k: number;
  state: Uint8Array;
}
export interface EntryFrame {
  type: "entry";
  index: number;
  update: Uint8Array;
}
export interface SyncedFrame {
  type: "synced";
  next: number;
}
export interface AckFrame {
  type: "ack";
  seq: number;
  /** The log position after the last acknowledged entry. The client holds all entries of others below it. */
  next: number;
}
export interface ServerAwarenessFrame {
  type: "server-awareness";
  data: Uint8Array;
}
export interface SeedRequestFrame {
  type: "seed-request";
  gen: number;
  /** 0: seed from the file. 1: restore seed from the document of the page. */
  mode: number;
}
export interface SnapshotRequestFrame {
  type: "snapshot-request";
  gen: number;
  k: number;
}
export interface RoleFrame {
  type: "role";
  syncer: boolean;
}
export interface EventFrame {
  type: "event";
  name: string;
  payload: string;
}
export interface PongFrame {
  type: "pong";
  nonce: number;
}
export interface StoredFrame {
  type: "stored";
  gen: number;
  /** The log position that the stored file covers. */
  pos: number;
}
export type ServerFrame =
  | WelcomeFrame
  | ResetFrame
  | StateFrame
  | EntryFrame
  | SyncedFrame
  | AckFrame
  | ServerAwarenessFrame
  | SeedRequestFrame
  | SnapshotRequestFrame
  | RoleFrame
  | EventFrame
  | PongFrame
  | StoredFrame;

export class FrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

function uint(e: encoding.Encoder, v: number): void {
  if (!Number.isSafeInteger(v) || v < 0) throw new FrameError(`not an unsigned integer: ${v}`);
  encoding.writeVarUint(e, v);
}

/** Client frames. */
export function encodeClientFrame(f: ClientFrame): Uint8Array {
  const e = encoding.createEncoder();
  switch (f.type) {
    case "join":
      uint(e, FrameType.Join);
      uint(e, f.version);
      encoding.writeVarString(e, f.token);
      encoding.writeVarString(e, f.editor);
      uint(e, f.schema);
      encoding.writeVarString(e, f.epoch);
      encoding.writeVarString(e, f.instance);
      uint(e, f.next);
      uint(e, f.counter);
      encoding.writeVarString(e, f.hostVersion);
      uint(e, f.unsaved ? 1 : 0);
      break;
    case "update":
      uint(e, FrameType.Update);
      uint(e, f.gen);
      uint(e, f.seq);
      encoding.writeVarUint8Array(e, f.update);
      break;
    case "awareness":
      uint(e, FrameType.Awareness);
      encoding.writeVarUint8Array(e, f.data);
      break;
    case "seeded":
      uint(e, FrameType.Seeded);
      uint(e, f.gen);
      break;
    case "snapshot":
      uint(e, FrameType.Snapshot);
      uint(e, f.gen);
      uint(e, f.k);
      encoding.writeVarUint8Array(e, f.state);
      break;
    case "ping":
      uint(e, FrameType.Ping);
      uint(e, f.nonce);
      break;
    case "client-error":
      uint(e, FrameType.ClientError);
      uint(e, f.code);
      uint(e, f.index);
      encoding.writeVarString(e, f.message);
      break;
  }
  return encoding.toUint8Array(e);
}

/** Server frames. The client does not need them. Tests and a fake server use them. */
export function encodeServerFrame(f: ServerFrame): Uint8Array {
  const e = encoding.createEncoder();
  switch (f.type) {
    case "welcome":
      uint(e, FrameType.Welcome);
      uint(e, f.canWrite ? 1 : 0);
      encoding.writeVarString(e, f.instance);
      uint(e, f.gen);
      encoding.writeVarString(e, f.epoch);
      uint(e, f.state);
      uint(e, f.resume ? 1 : 0);
      uint(e, f.stored);
      uint(e, f.restore ? 1 : 0);
      break;
    case "reset":
      uint(e, FrameType.Reset);
      uint(e, f.gen);
      encoding.writeVarString(e, f.epoch);
      uint(e, f.state);
      break;
    case "state":
      uint(e, FrameType.State);
      uint(e, f.k);
      encoding.writeVarUint8Array(e, f.state);
      break;
    case "entry":
      uint(e, FrameType.Entry);
      uint(e, f.index);
      encoding.writeVarUint8Array(e, f.update);
      break;
    case "synced":
      uint(e, FrameType.Synced);
      uint(e, f.next);
      break;
    case "ack":
      uint(e, FrameType.Ack);
      uint(e, f.seq);
      uint(e, f.next);
      break;
    case "server-awareness":
      uint(e, FrameType.ServerAwareness);
      encoding.writeVarUint8Array(e, f.data);
      break;
    case "seed-request":
      uint(e, FrameType.SeedRequest);
      uint(e, f.gen);
      uint(e, f.mode);
      break;
    case "snapshot-request":
      uint(e, FrameType.SnapshotRequest);
      uint(e, f.gen);
      uint(e, f.k);
      break;
    case "role":
      uint(e, FrameType.Role);
      uint(e, f.syncer ? 1 : 0);
      break;
    case "event":
      uint(e, FrameType.Event);
      encoding.writeVarString(e, f.name);
      encoding.writeVarString(e, f.payload);
      break;
    case "pong":
      uint(e, FrameType.Pong);
      uint(e, f.nonce);
      break;
    case "stored":
      uint(e, FrameType.Stored);
      uint(e, f.gen);
      uint(e, f.pos);
      break;
  }
  return encoding.toUint8Array(e);
}

function readUint(d: decoding.Decoder): number {
  const v = decoding.readVarUint(d);
  if (!Number.isSafeInteger(v)) throw new FrameError("integer out of range");
  return v;
}

// The result holds copies, so a frame does not keep the receive buffer alive.
function readBytes(d: decoding.Decoder): Uint8Array {
  return Uint8Array.from(decoding.readVarUint8Array(d));
}

function finish<T>(d: decoding.Decoder, f: T): T {
  if (decoding.hasContent(d)) throw new FrameError("extra bytes after the last field");
  return f;
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof FrameError) throw err;
    throw new FrameError(err instanceof Error ? err.message : String(err));
  }
}

/** Parses one server frame. It throws FrameError for a malformed frame or an unknown type. */
export function decodeServerFrame(msg: Uint8Array): ServerFrame {
  return wrap(() => {
    const d = decoding.createDecoder(msg);
    const t = readUint(d);
    switch (t) {
      case FrameType.Welcome:
        return finish(d, {
          type: "welcome",
          canWrite: readUint(d) === 1,
          instance: decoding.readVarString(d),
          gen: readUint(d),
          epoch: decoding.readVarString(d),
          state: readUint(d),
          resume: readUint(d) === 1,
          stored: readUint(d),
          restore: readUint(d) === 1,
        } satisfies WelcomeFrame);
      case FrameType.Reset:
        return finish(d, {
          type: "reset",
          gen: readUint(d),
          epoch: decoding.readVarString(d),
          state: readUint(d),
        } satisfies ResetFrame);
      case FrameType.State:
        return finish(d, { type: "state", k: readUint(d), state: readBytes(d) } satisfies StateFrame);
      case FrameType.Entry:
        return finish(d, { type: "entry", index: readUint(d), update: readBytes(d) } satisfies EntryFrame);
      case FrameType.Synced:
        return finish(d, { type: "synced", next: readUint(d) } satisfies SyncedFrame);
      case FrameType.Ack:
        return finish(d, { type: "ack", seq: readUint(d), next: readUint(d) } satisfies AckFrame);
      case FrameType.ServerAwareness:
        return finish(d, { type: "server-awareness", data: readBytes(d) } satisfies ServerAwarenessFrame);
      case FrameType.SeedRequest:
        return finish(d, { type: "seed-request", gen: readUint(d), mode: readUint(d) } satisfies SeedRequestFrame);
      case FrameType.SnapshotRequest:
        return finish(d, {
          type: "snapshot-request",
          gen: readUint(d),
          k: readUint(d),
        } satisfies SnapshotRequestFrame);
      case FrameType.Role:
        return finish(d, { type: "role", syncer: readUint(d) === 1 } satisfies RoleFrame);
      case FrameType.Event:
        return finish(d, {
          type: "event",
          name: decoding.readVarString(d),
          payload: decoding.readVarString(d),
        } satisfies EventFrame);
      case FrameType.Pong:
        return finish(d, { type: "pong", nonce: readUint(d) } satisfies PongFrame);
      case FrameType.Stored:
        return finish(d, { type: "stored", gen: readUint(d), pos: readUint(d) } satisfies StoredFrame);
      default:
        throw new FrameError(`unknown server frame type ${t}`);
    }
  });
}

/** Parses one client frame. It throws FrameError for a malformed frame or an unknown type. */
export function decodeClientFrame(msg: Uint8Array): ClientFrame {
  return wrap(() => {
    const d = decoding.createDecoder(msg);
    const t = readUint(d);
    switch (t) {
      case FrameType.Join:
        return finish(d, {
          type: "join",
          version: readUint(d),
          token: decoding.readVarString(d),
          editor: decoding.readVarString(d),
          schema: readUint(d),
          epoch: decoding.readVarString(d),
          instance: decoding.readVarString(d),
          next: readUint(d),
          counter: readUint(d),
          hostVersion: decoding.readVarString(d),
          unsaved: readUint(d) === 1,
        } satisfies JoinFrame);
      case FrameType.Update:
        return finish(d, {
          type: "update",
          gen: readUint(d),
          seq: readUint(d),
          update: readBytes(d),
        } satisfies UpdateFrame);
      case FrameType.Awareness:
        return finish(d, { type: "awareness", data: readBytes(d) } satisfies AwarenessFrame);
      case FrameType.Seeded:
        return finish(d, { type: "seeded", gen: readUint(d) } satisfies SeededFrame);
      case FrameType.Snapshot:
        return finish(d, {
          type: "snapshot",
          gen: readUint(d),
          k: readUint(d),
          state: readBytes(d),
        } satisfies SnapshotFrame);
      case FrameType.Ping:
        return finish(d, { type: "ping", nonce: readUint(d) } satisfies PingFrame);
      case FrameType.ClientError:
        return finish(d, {
          type: "client-error",
          code: readUint(d),
          index: readUint(d),
          message: decoding.readVarString(d),
        } satisfies ClientErrorFrame);
      default:
        throw new FrameError(`unknown client frame type ${t}`);
    }
  });
}
