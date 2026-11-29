import { describe, expect, test } from "vitest";
import {
  FrameError,
  decodeClientFrame,
  decodeServerFrame,
  encodeClientFrame,
  encodeServerFrame,
  type ClientFrame,
  type ServerFrame,
} from "./frames";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

// The same hex strings are in internal/relay/golden_test.go. Both sides must keep them equal.
const clientGolden: Array<[string, string, ClientFrame]> = [
  [
    "join",
    "010103746f6b026d6401026162026931ac0207027631" + "01",
    { type: "join", version: 1, token: "tok", editor: "md", schema: 1, epoch: "ab", instance: "i1", next: 300, counter: 7, hostVersion: "v1", unsaved: true },
  ],
  [
    "join with no claim",
    "010103746f6b026d6401026162026931ac02070000",
    { type: "join", version: 1, token: "tok", editor: "md", schema: 1, epoch: "ab", instance: "i1", next: 300, counter: 7, hostVersion: "", unsaved: false },
  ],
  ["update", "0202820103010203", { type: "update", gen: 2, seq: 130, update: Uint8Array.of(1, 2, 3) }],
  [
    "update max seq",
    "0201ffffffffffffff0f00",
    { type: "update", gen: 1, seq: Number.MAX_SAFE_INTEGER, update: new Uint8Array(0) },
  ],
  ["awareness", "030109", { type: "awareness", data: Uint8Array.of(9) }],
  ["seeded", "0405", { type: "seeded", gen: 5 }],
  ["snapshot", "0501f403020708", { type: "snapshot", gen: 1, k: 500, state: Uint8Array.of(7, 8) }],
  ["ping", "0603", { type: "ping", nonce: 3 }],
  ["client error", "0701020178", { type: "client-error", code: 1, index: 2, message: "x" }],
];

const serverGolden: Array<[string, string, ServerFrame]> = [
  [
    "welcome",
    "200102696e03016502010700",
    { type: "welcome", canWrite: true, instance: "in", gen: 3, epoch: "e", state: 2, resume: true, stored: 7, restore: false },
  ],
  [
    "welcome of a restore",
    "200102696e03016501000701",
    { type: "welcome", canWrite: true, instance: "in", gen: 3, epoch: "e", state: 1, resume: false, stored: 7, restore: true },
  ],
  ["reset", "2104016501", { type: "reset", gen: 4, epoch: "e", state: 1 }],
  ["state", "22070105", { type: "state", k: 7, state: Uint8Array.of(5) }],
  ["entry", "238101020606", { type: "entry", index: 129, update: Uint8Array.of(6, 6) }],
  ["synced", "2409", { type: "synced", next: 9 }],
  ["ack", "25800105", { type: "ack", seq: 128, next: 5 }],
  ["stored", "2c038101", { type: "stored", gen: 3, pos: 129 }],
  ["awareness", "260100", { type: "server-awareness", data: Uint8Array.of(0) }],
  ["seed request", "270200", { type: "seed-request", gen: 2, mode: 0 }],
  ["restore seed request", "270201", { type: "seed-request", gen: 2, mode: 1 }],
  ["snapshot request", "2802d804", { type: "snapshot-request", gen: 2, k: 600 }],
  ["role", "2901", { type: "role", syncer: true }],
  ["event", "2a016e027b7d", { type: "event", name: "n", payload: "{}" }],
  ["pong", "2b05", { type: "pong", nonce: 5 }],
];

describe("frames", () => {
  test.each(clientGolden)("client frame %s matches the bytes of the Go side", (_n, h, frame) => {
    expect(hex(encodeClientFrame(frame))).toBe(h);
    expect(decodeClientFrame(bytes(h))).toEqual(frame);
  });

  test.each(serverGolden)("server frame %s matches the bytes of the Go side", (_n, h, frame) => {
    expect(hex(encodeServerFrame(frame))).toBe(h);
    expect(decodeServerFrame(bytes(h))).toEqual(frame);
  });

  test("a string holds the length in bytes, not in characters", () => {
    const f: ClientFrame = { type: "client-error", code: 1, index: 0, message: "é€😀" };
    const b = encodeClientFrame(f);
    expect(hex(b)).toBe("070100" + "09" + Buffer.from("é€😀").toString("hex"));
    expect(decodeClientFrame(b)).toEqual(f);
  });

  test("a decoder refuses bad input", () => {
    const bad: Array<[string, string]> = [
      ["empty", ""],
      ["unknown type", "7f"],
      ["extra bytes", "240900"],
      ["truncated bytes field", "22070205"],
      ["truncated uint", "2480"],
      ["uint above 2^53", "24ffffffffffffffff01"],
    ];
    for (const [name, h] of bad) {
      expect(() => decodeServerFrame(bytes(h)), name).toThrow(FrameError);
    }
  });

  test("an encoder refuses an integer that the relay refuses", () => {
    expect(() => encodeClientFrame({ type: "ping", nonce: -1 })).toThrow(FrameError);
    expect(() => encodeClientFrame({ type: "ping", nonce: 1.5 })).toThrow(FrameError);
    expect(() => encodeClientFrame({ type: "ping", nonce: 2 ** 53 })).toThrow(FrameError);
  });

  test("a server frame holds copies, not views of the receive buffer", () => {
    const buf = bytes("22070105");
    const f = decodeServerFrame(buf);
    buf.fill(0);
    expect(f).toEqual({ type: "state", k: 7, state: Uint8Array.of(5) });
  });
});
