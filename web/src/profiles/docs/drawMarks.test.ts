// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { ALLOW_PREFIX, DrawBreaker, MARK_PREFIX, MAX_MARKS, MAX_TRIPS, NotStoredError, TRIP_PREFIX, drawTuning, resetDrawBreaker, sourceHash, type BreakerEnv, type ChannelLike } from "./drawMarks";

class FakeStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  [name: string]: unknown;
}

// A channel hub: a message of one channel reaches each other channel, as with `BroadcastChannel`.
class Hub {
  readonly channels = new Set<FakeChannel>();
  make(): FakeChannel {
    const channel = new FakeChannel(this);
    this.channels.add(channel);
    return channel;
  }
}
class FakeChannel implements ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(private readonly hub: Hub) {}
  postMessage(message: unknown): void {
    for (const other of this.hub.channels) if (other !== this) setTimeout(() => other.onmessage?.({ data: message }), 0);
  }
  close(): void {
    this.hub.channels.delete(this);
  }
}

const made: DrawBreaker[] = [];
let tabs = 0;
function breaker(overrides: Partial<Omit<BreakerEnv, "storage">> & { storage?: Storage | null } = {}): DrawBreaker {
  const { storage: given, ...rest } = overrides;
  const storage = given === undefined ? new FakeStorage() : given;
  const env: BreakerEnv = {
    file: "file-1",
    tab: `tab-${++tabs}`,
    storage: () => storage,
    channel: null,
    now: () => Date.now(),
    hidden: () => false,
    stallMs: 60,
    budgetMs: 100_000,
    yieldMs: 5,
    answerWaitMs: 80,
    ...rest,
  };
  const value = new DrawBreaker(env);
  made.push(value);
  return value;
}

const busy = (ms: number): void => {
  for (const end = performance.now() + ms; performance.now() < end; );
};
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const marksOf = (storage: Storage, tab: string): { hash: string; file: string; tab: string }[] => JSON.parse(storage.getItem(MARK_PREFIX + tab) ?? "[]");

afterEach(() => {
  for (const value of made.splice(0)) value.dispose();
  resetDrawBreaker();
  delete (globalThis as { __BN_DRAW_TUNING?: unknown }).__BN_DRAW_TUNING;
});

describe("the hash of a source", () => {
  it("is the same for the same text and differs for another text", () => {
    expect(sourceHash("graph TD\nA-->B")).toBe(sourceHash("graph TD\nA-->B"));
    expect(sourceHash("graph TD\nA-->B")).not.toBe(sourceHash("graph TD\nA-->C"));
    expect(sourceHash("")).toMatch(/^[0-9a-f]+$/);
  });

  it("gives no collision for 5000 different sources", () => {
    const seen = new Set(Array.from({ length: 5000 }, (_, i) => sourceHash(`graph TD\nN${i}-->N${i + 1}`)));
    expect(seen.size).toBe(5000);
  });
});

describe("rule 1: the mark is on disk before the draw starts", () => {
  it("writes the mark at once, and starts the job in a later task", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t" });
    let started = false;
    const run = b.run("graph TD\nA-->B", async () => {
      started = true;
      expect(marksOf(storage, "t").map((mark) => mark.hash)).toEqual([sourceHash("graph TD\nA-->B")]);
    });
    expect(marksOf(storage, "t")).toHaveLength(1);
    expect(started).toBe(false);
    await run;
    expect(started).toBe(true);
  });

  it("stores the file id and the tab in the mark", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", file: "doc-9" });
    const run = b.run("a", async () => undefined);
    expect(marksOf(storage, "t")[0]).toMatchObject({ file: "doc-9", tab: "t" });
    await run;
  });

  it("removes the mark when the draw ends, with a result or with an error", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t" });
    await b.run("a", async () => 1);
    await b.idle();
    expect(storage.getItem(MARK_PREFIX + "t")).toBeNull();
    await expect(b.run("b", () => Promise.reject(new Error("syntax")))).rejects.toThrow("syntax");
    await b.idle();
    expect(storage.getItem(MARK_PREFIX + "t")).toBeNull();
    expect(b.isTripped()).toBe(false);
  });

  it("keeps at most 50 marks for one tab", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", yieldMs: 20 });
    const runs = Array.from({ length: MAX_MARKS + 10 }, (_, i) => b.run(`source ${i}`, async () => undefined));
    expect(marksOf(storage, "t")).toHaveLength(MAX_MARKS);
    await Promise.all(runs);
    await b.idle();
  });
});

describe("rule 2: a slow draw trips the breaker when it ends", () => {
  it("trips for a stall above the threshold", async () => {
    const b = breaker();
    await b.run("a", async () => busy(150));
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });

  it("does not trip for a gap that the page declares as the wait of the user", async () => {
    const b = breaker({ stallMs: 60, yieldMs: 5 });
    await b.run("a", async () => {
      await wait(30);
      const before = performance.now();
      busy(200);
      b.ignoreGap(before);
      await wait(60);
    });
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });

  it("still trips for a stall that ends just before the call that the user holds open", async () => {
    for (let i = 0; i < 5; i++) {
      const b = breaker({ stallMs: 60, yieldMs: 5, hardMs: 250 });
      await b.run(`s${i}`, async () => {
        await wait(30);
        const poll = new Promise<void>((resolve) => setTimeout(resolve, 1));
        busy(400);
        await poll;
        b.ignoreGap(performance.now());
        await wait(60);
      }, false, false);
      await b.idle();
      expect(b.isTripped()).toBe(true);
    }
  });

  it("still trips for the same gap when the page does not declare it", async () => {
    const b = breaker({ stallMs: 60, yieldMs: 5 });
    await b.run("a", async () => {
      await wait(30);
      busy(200);
      await wait(60);
    });
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });

  it("does not trip for a draw that waits a long time with no stall", async () => {
    const b = breaker();
    await b.run("a", () => wait(400));
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });

  it("does not trip for many short stalls that add up to more than the threshold", async () => {
    const b = breaker({ stallMs: 120 });
    await b.run("a", async () => {
      for (let i = 0; i < 6; i++) {
        busy(40);
        await wait(25);
      }
    });
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });

  it("counts a stall after the job ends, for example the commit of the SVG", async () => {
    const b = breaker();
    await b.run("a", async () => {
      setTimeout(() => busy(150), 30);
    });
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });

  it("does not count the gaps of a tab in the background", async () => {
    const b = breaker({ hidden: () => true });
    await b.run("a", async () => busy(150));
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });
});

describe("rule 3: a trip is for the document, in this browser", () => {
  it("is a record with the file id in the local storage, and a new load of the page finds it", async () => {
    const storage = new FakeStorage();
    const first = breaker({ storage });
    await first.run("a", async () => busy(150));
    await first.idle();
    expect(storage.getItem(TRIP_PREFIX + "file-1")).not.toBeNull();
    expect(breaker({ storage }).isTripped()).toBe(true);
  });

  it("does not hold another file", async () => {
    const storage = new FakeStorage();
    const first = breaker({ storage });
    first.trip();
    expect(breaker({ storage, file: "file-2" }).isTripped()).toBe(false);
  });

  it("goes out with clearTrip", () => {
    const storage = new FakeStorage();
    const b = breaker({ storage });
    b.trip();
    expect(b.isTripped()).toBe(true);
    b.clearTrip();
    expect(b.isTripped()).toBe(false);
    expect(breaker({ storage }).isTripped()).toBe(false);
  });

  it("keeps at most 200 records, and the oldest go out", () => {
    const storage = new FakeStorage();
    let time = 1000;
    for (let i = 0; i < MAX_TRIPS + 5; i++) breaker({ storage, file: `f${i}`, now: () => time++ }).trip();
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)!).filter((key) => key.startsWith(TRIP_PREFIX));
    expect(keys).toHaveLength(MAX_TRIPS);
    expect(keys).not.toContain(TRIP_PREFIX + "f0");
    expect(keys).toContain(TRIP_PREFIX + `f${MAX_TRIPS + 4}`);
  });

  it("tells the subscribers when a trip starts and when it goes out", () => {
    const b = breaker();
    let calls = 0;
    b.subscribe(() => calls++);
    b.trip();
    b.clearTrip();
    expect(calls).toBe(2);
  });
});

describe("storage that does not work", () => {
  const broken = {
    get length(): number {
      throw new Error("off");
    },
    getItem() {
      throw new Error("off");
    },
    setItem() {
      throw new Error("off");
    },
    removeItem() {
      throw new Error("off");
    },
    key() {
      throw new Error("off");
    },
    clear() {
      throw new Error("off");
    },
  } as unknown as Storage;

  it.each([
    ["throws", broken],
    ["is missing", null],
  ])("draws only on a click when the storage %s, and keeps the trip in memory", async (_name, storage) => {
    const b = breaker({ storage });
    await b.inspected;
    expect(b.canStore()).toBe(false);
    expect(b.holds()).toBe(true);
    let started = false;
    await expect(
      b.run("a", async () => {
        started = true;
      }),
    ).rejects.toBeInstanceOf(NotStoredError);
    expect(started).toBe(false);
    expect(await b.run("b", async () => "drawn", true)).toBe("drawn");
    await b.run("c", async () => busy(150), true);
    await b.idle();
    expect(b.isTripped()).toBe(true);
    b.clearTrip();
    expect(b.isTripped()).toBe(false);
  });

  it("stops the draws when a write of the mark fails later", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage });
    await b.inspected;
    expect(b.canStore()).toBe(true);
    const set = storage.setItem.bind(storage);
    storage.setItem = () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    await expect(b.run("a", async () => 1)).rejects.toBeInstanceOf(NotStoredError);
    expect(b.canStore()).toBe(false);
    storage.setItem = set;
  });

  it("does not throw when the storage holds text that is not JSON", async () => {
    const storage = new FakeStorage();
    storage.setItem(MARK_PREFIX + "other", "{not json");
    storage.setItem(MARK_PREFIX + "other2", JSON.stringify([{ file: 3 }, "x", null]));
    const b = breaker({ storage });
    await b.inspected;
    expect(b.isTripped()).toBe(false);
  });
});

describe("rule 6: two tabs", () => {
  const foreign = (storage: Storage, tab: string, file: string, age: number) =>
    storage.setItem(MARK_PREFIX + tab, JSON.stringify([{ hash: "h", file, tab, at: Date.now() - age }]));

  it("does not trip for the young mark of a tab that answers, so a second tab draws as normal", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const first = breaker({ storage, tab: "a", channel: hub.make() });
    const run = first.run("a", () => wait(300));
    const second = breaker({ storage, tab: "b", channel: hub.make() });
    await second.inspected;
    expect(second.isReady()).toBe(true);
    expect(second.isTripped()).toBe(false);
    await run;
    await first.idle();
  });

  it("does not wait the full time when the tab answers", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const first = breaker({ storage, tab: "a", channel: hub.make() });
    const run = first.run("a", () => wait(300));
    const began = Date.now();
    await breaker({ storage, tab: "b", channel: hub.make(), answerWaitMs: 2000 }).inspected;
    expect(Date.now() - began).toBeLessThan(500);
    await run;
    await first.idle();
  });

  it("trips for the mark of a tab that does not answer, and removes the mark", async () => {
    const storage = new FakeStorage();
    foreign(storage, "dead", "file-1", 1000);
    const b = breaker({ storage, channel: new Hub().make() });
    expect(b.isReady()).toBe(false);
    await b.inspected;
    expect(b.isReady()).toBe(true);
    expect(b.isTripped()).toBe(true);
    expect(storage.getItem(MARK_PREFIX + "dead")).toBeNull();
  });

  it("trips for the mark of a tab that answers but is older than 30 seconds", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const first = breaker({ storage, tab: "a", channel: hub.make() });
    const run = first.run("a", () => wait(100));
    storage.setItem(MARK_PREFIX + "a", JSON.stringify([{ hash: "h", file: "file-1", tab: "a", at: Date.now() - 31_000 }]));
    const second = breaker({ storage, tab: "b", channel: hub.make() });
    await second.inspected;
    expect(second.isTripped()).toBe(true);
    await run;
  });

  it("trips for an old mark of a tab that answers for a young mark", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const first = breaker({ storage, tab: "a", channel: hub.make() });
    const run = first.run("a", () => wait(150));
    const young = JSON.parse(storage.getItem(MARK_PREFIX + "a")!) as object[];
    storage.setItem(MARK_PREFIX + "a", JSON.stringify([{ hash: "old", file: "file-1", tab: "a", at: Date.now() - 31_000 }, ...young]));
    const second = breaker({ storage, tab: "b", channel: hub.make() });
    await second.inspected;
    expect(second.isTripped()).toBe(true);
    await run;
  });

  it("turns the dead mark of another file into a trip for that file", async () => {
    const storage = new FakeStorage();
    foreign(storage, "dead", "file-2", 1000);
    const b = breaker({ storage, channel: new Hub().make() });
    await b.inspected;
    expect(b.isTripped()).toBe(false);
    expect(storage.getItem(MARK_PREFIX + "dead")).toBeNull();
    expect(storage.getItem(TRIP_PREFIX + "file-2")).not.toBeNull();
    expect(breaker({ storage, file: "file-2" }).isTripped()).toBe(true);
  });

  it("does not trip a file for the young mark of a live tab of another file", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const first = breaker({ storage, tab: "a", file: "file-2", channel: hub.make() });
    const run = first.run("a", () => wait(300));
    await breaker({ storage, tab: "b", channel: hub.make() }).inspected;
    expect(storage.getItem(TRIP_PREFIX + "file-2")).toBeNull();
    await run;
    await first.idle();
  });

  it("does not take a mark of its own tab as a dead draw", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "same" });
    await b.inspected;
    const run = b.run("a", () => wait(50));
    await run;
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });

  it("without a channel, trips for a mark older than 10 seconds and not for a younger mark", async () => {
    const storage = new FakeStorage();
    foreign(storage, "young", "file-1", 2000);
    const young = breaker({ storage });
    await young.inspected;
    expect(young.isTripped()).toBe(false);
    foreign(storage, "old", "file-1", 11_000);
    const old = breaker({ storage });
    await old.inspected;
    expect(old.isTripped()).toBe(true);
  });

  it("turns a mark that is older than a day into a trip, for its file and for any later load", async () => {
    const storage = new FakeStorage();
    foreign(storage, "ancient", "file-1", 2 * 24 * 3600 * 1000);
    const other = breaker({ storage, file: "file-9" });
    await other.inspected;
    expect(other.isTripped()).toBe(false);
    expect(storage.getItem(MARK_PREFIX + "ancient")).toBeNull();
    expect(breaker({ storage }).isTripped()).toBe(true);
  });

  it("trips for a dead mark of a page that the browser killed 25 hours ago", async () => {
    const storage = new FakeStorage();
    let clock = Date.now();
    const now = () => clock;
    void breaker({ storage, now }).run("hostile", () => new Promise<never>(() => undefined));
    await wait(20);
    clock += 25 * 3600 * 1000;
    const again = breaker({ storage, now });
    await again.inspected;
    expect(again.isTripped()).toBe(true);
  });

  it("a tab does not write the key of another tab", async () => {
    const storage = new FakeStorage();
    const a = breaker({ storage, tab: "a" });
    const b = breaker({ storage, tab: "b" });
    const runs = [a.run("one", async () => undefined), b.run("two", async () => undefined)];
    expect(marksOf(storage, "a").map((mark) => mark.hash)).toEqual([sourceHash("one")]);
    expect(marksOf(storage, "b").map((mark) => mark.hash)).toEqual([sourceHash("two")]);
    await Promise.all(runs);
  });
});

describe("the leave of a page", () => {
  it("removes the marks and makes no trip when the thread is free", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", yieldMs: 200 });
    const run = b.run("a", async () => undefined);
    b.leave();
    expect(storage.getItem(MARK_PREFIX + "t")).toBeNull();
    expect(b.isTripped()).toBe(false);
    await run;
  });

  it("makes a trip when the gap since the last tick is above the threshold", async () => {
    const b = breaker({ yieldMs: 200, stallMs: 50 });
    const run = b.run("a", async () => undefined);
    busy(80);
    b.leave();
    expect(b.isTripped()).toBe(true);
    await run;
  });
});

describe("the leave of a page in Firefox", () => {
  it("makes a trip when a timer tick saw the stall before the leave", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, yieldMs: 5, stallMs: 50 });
    const run = b.run("a", () => wait(500));
    await wait(10);
    busy(120);
    await wait(60);
    b.leave();
    expect(b.isTripped()).toBe(true);
    await run;
  });
});

describe("rule 7: the tuning of the tests", () => {
  it("is empty without testHooks", () => {
    (globalThis as { __BN_DRAW_TUNING?: unknown }).__BN_DRAW_TUNING = { stallMs: 1 };
    expect(drawTuning()).toEqual({});
  });

  it("is read with testHooks", () => {
    const config = document.createElement("script");
    config.id = "mw-config";
    config.type = "application/json";
    config.textContent = JSON.stringify({ testHooks: true });
    document.body.append(config);
    (globalThis as { __BN_DRAW_TUNING?: unknown }).__BN_DRAW_TUNING = { stallMs: 7 };
    try {
      expect(drawTuning()).toEqual({ stallMs: 7 });
    } finally {
      config.remove();
    }
  });
});

describe("the budget of a page", () => {
  it("trips when many draws below the threshold add up above the budget", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, stallMs: 200, budgetMs: 300 });
    let draws = 0;
    for (let i = 0; i < 8 && !b.isTripped(); i++) {
      await b.run(`d${i}`, async () => busy(120));
      await b.idle();
      draws++;
    }
    expect(b.isTripped()).toBe(true);
    expect(draws).toBeLessThanOrEqual(5);
    expect(b.stats.worst).toBeLessThan(200);
    expect(breaker({ storage, stallMs: 200, budgetMs: 300 }).isTripped()).toBe(true);
  });

  it("does not trip for many normal draws with small stalls", async () => {
    const b = breaker({ stallMs: 200, budgetMs: 300 });
    for (let i = 0; i < 30; i++) {
      await b.run(`d${i}`, async () => busy(15));
      await b.idle();
    }
    expect(b.isTripped()).toBe(false);
  });

  it("does not count a stall during the yield before the job", async () => {
    const b = breaker({ stallMs: 60, yieldMs: 40 });
    const run = b.run("a", async () => undefined);
    busy(150);
    await run;
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });

  it("does not count a wait that has no stall, also when it is long", async () => {
    const b = breaker({ stallMs: 60, budgetMs: 100 });
    await b.run("a", () => wait(400));
    await b.idle();
    expect(b.isTripped()).toBe(false);
  });
});

describe("the choice to draw again", () => {
  it("is a record, and a stall no longer trips the document", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage });
    b.trip();
    b.allowDraws();
    expect(b.isTripped()).toBe(false);
    expect(storage.getItem(ALLOW_PREFIX + "file-1")).not.toBeNull();
    const next = breaker({ storage, budgetMs: 50 });
    expect(next.isAllowed()).toBe(true);
    await next.run("a", async () => busy(150));
    await next.run("b", async () => busy(150));
    await next.idle();
    expect(next.isTripped()).toBe(false);
  });

  it("goes out with a dead mark, which trips the document again", async () => {
    const storage = new FakeStorage();
    breaker({ storage }).allowDraws();
    storage.setItem(MARK_PREFIX + "dead", JSON.stringify([{ hash: "h", file: "file-1", tab: "dead", at: Date.now() - 20_000 }]));
    const b = breaker({ storage });
    await b.inspected;
    expect(b.isTripped()).toBe(true);
    expect(b.isAllowed()).toBe(false);
  });

  it("does not hold another file", () => {
    const storage = new FakeStorage();
    breaker({ storage }).allowDraws();
    expect(breaker({ storage, file: "file-2" }).isAllowed()).toBe(false);
  });
});

describe("the visibility of the page", () => {
  it("waits for a visible page, and then resolves", async () => {
    let hidden = true;
    const b = breaker({ hidden: () => hidden });
    let done = false;
    void b.whenVisible().then(() => (done = true));
    await wait(20);
    expect(done).toBe(false);
    b.bump();
    await wait(20);
    expect(done).toBe(false);
    hidden = false;
    b.bump();
    await wait(20);
    expect(done).toBe(true);
  });

  it("resolves at once for a visible page", async () => {
    await breaker().whenVisible();
  });
});

// The test page lives on after its leave: this puts back the mark of a page that died, 20 s old.
function ageMark(storage: Storage, tab: string): void {
  const marks = marksOf(storage, tab).map((mark) => ({ ...mark, at: Date.now() - 20_000 }));
  storage.setItem(MARK_PREFIX + tab, JSON.stringify(marks));
}

describe("a draw that the user asked for", () => {
  it("adds no stall to the sum, so many draws above the noise do not pass the budget", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 1000, budgetMs: 250, yieldMs: 5 });
    for (let i = 0; i < 4; i++) await b.run(`asked ${i}`, async () => busy(120), false, false);
    await b.idle();
    expect(b.isTripped()).toBe(false);
    expect(b.stats.sum).toBe(0);
    expect(b.stats.draws).toBe(4);
  });

  it("counts the same draws in the sum when they are not asked for", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 1000, budgetMs: 250, yieldMs: 5 });
    for (let i = 0; i < 4; i++) await b.run(`own ${i}`, async () => busy(120));
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });

  it("still trips for one stall above the stall limit", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 100, budgetMs: 100_000, yieldMs: 5 });
    await b.run("hostile", async () => busy(300), false, false);
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });
});

describe("the hard limit of an allowed document", () => {
  it("trips and removes the choice for one stall above the hard limit", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 100, hardMs: 250, budgetMs: 100_000, yieldMs: 5 });
    b.allowDraws();
    await b.run("hostile", async () => busy(400));
    await b.idle();
    expect(b.isTripped()).toBe(true);
    expect(b.isAllowed()).toBe(false);
  });

  it("makes no trip for a stall above the stall limit but below the hard limit", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 100, hardMs: 600, budgetMs: 100_000, yieldMs: 5 });
    b.allowDraws();
    await b.run("slow", async () => busy(300));
    await b.idle();
    expect(b.isTripped()).toBe(false);
    expect(b.isAllowed()).toBe(true);
  });

  it("uses five times the stall limit when no hard limit is set", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 60, budgetMs: 100_000, yieldMs: 5 });
    b.allowDraws();
    await b.run("hostile", async () => busy(450));
    await b.idle();
    expect(b.isTripped()).toBe(true);
  });
});

describe("the leave of a page in the middle of a freeze", () => {
  it("removes the mark and makes no trip when the gap is above 250 ms but below the stall limit", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 2000, yieldMs: 5 });
    const run = b.run("normal", () => wait(500));
    await wait(10);
    busy(400);
    b.leave();
    expect(b.isTripped()).toBe(false);
    expect(marksOf(storage, "t")).toEqual([]);
    await run;
  });

  it("keeps the mark when the gap is above the stall limit, so the next load trips", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 200, budgetMs: 100_000, yieldMs: 5 });
    b.allowDraws();
    const run = b.run("hostile", () => wait(500));
    await wait(10);
    busy(400);
    b.leave();
    expect(b.isTripped()).toBe(false);
    expect(marksOf(storage, "t")).toHaveLength(1);
    const kept = storage.getItem(MARK_PREFIX + "t") ?? "";
    await run;
    storage.setItem(MARK_PREFIX + "t", kept);
    ageMark(storage, "t");
    const next = breaker({ storage });
    await next.inspected;
    expect(next.isTripped()).toBe(true);
  });

  it("keeps the mark in an allowed document, and the next load removes the choice and trips", async () => {
    const storage = new FakeStorage();
    breaker({ storage }).allowDraws();
    const b = breaker({ storage, tab: "t", stallMs: 200, yieldMs: 5 });
    const run = b.run("hostile", () => wait(500));
    await wait(10);
    busy(1500);
    b.leave();
    expect(marksOf(storage, "t")).toHaveLength(1);
    expect(storage.getItem(TRIP_PREFIX + "file-1")).toBeNull();
    const kept = storage.getItem(MARK_PREFIX + "t") ?? "";
    await run;
    storage.setItem(MARK_PREFIX + "t", kept);
    ageMark(storage, "t");
    const next = breaker({ storage });
    await next.inspected;
    expect(next.isTripped()).toBe(true);
    expect(next.isAllowed()).toBe(false);
  });

  it("removes the mark and makes no trip for a fast draw", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, tab: "t", stallMs: 2000, yieldMs: 5 });
    const run = b.run("fast", () => wait(300));
    await wait(40);
    b.leave();
    expect(marksOf(storage, "t")).toEqual([]);
    expect(b.isTripped()).toBe(false);
    await run;
  });

  it("does not read the late ticks of a tab in the background as a freeze", async () => {
    const storage = new FakeStorage();
    let hidden = false;
    const b = breaker({ storage, tab: "t", stallMs: 2000, yieldMs: 5, hidden: () => hidden });
    const run = b.run("a", () => wait(500));
    await wait(40);
    hidden = true;
    await wait(40);
    busy(400);
    b.leave();
    expect(marksOf(storage, "t")).toEqual([]);
    expect(b.isTripped()).toBe(false);
    await run;
  });

  it("adds the gap in progress to the sum of the stalls", async () => {
    const storage = new FakeStorage();
    const b = breaker({ storage, stallMs: 200, budgetMs: 300 });
    for (const name of ["d1", "d2"]) {
      await b.run(name, async () => busy(150));
      await b.idle();
    }
    expect(b.isTripped()).toBe(false);
    const third = b.run("d3", async () => undefined);
    await wait(10);
    busy(150);
    b.leave();
    expect(b.isTripped()).toBe(true);
    await third;
  });
});

describe("a tab that ends its draw before the ping", () => {
  it("answers the ping, so a normal document does not trip", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    const a = breaker({ storage, tab: "a", channel: hub.make() });
    await a.inspected;
    storage.setItem(MARK_PREFIX + "a", JSON.stringify([{ hash: "h", file: "file-1", tab: "a", at: Date.now() }]));
    const b = breaker({ storage, tab: "b", channel: hub.make() });
    await b.inspected;
    expect(storage.getItem(TRIP_PREFIX + "file-1")).toBeNull();
    expect(a.isTripped()).toBe(false);
  });

  it("is not a dead mark when the mark is gone from the storage after the wait", async () => {
    const storage = new FakeStorage();
    const hub = new Hub();
    storage.setItem(MARK_PREFIX + "ghost", JSON.stringify([{ hash: "h", file: "file-1", tab: "ghost", at: Date.now() }]));
    const b = breaker({ storage, tab: "b", channel: hub.make(), answerWaitMs: 60 });
    await wait(20);
    storage.removeItem(MARK_PREFIX + "ghost");
    await b.inspected;
    expect(storage.getItem(TRIP_PREFIX + "file-1")).toBeNull();
  });
});
