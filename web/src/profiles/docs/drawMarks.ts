// A draw of Mermaid runs on the main thread, and no time limit can stop it. The breaker bounds the damage of a hostile diagram:
// one document freezes one browser one time. After that, the page draws no diagram of that document by itself.
//
// - Before a draw, the page writes a mark (the hash of the source, the file id, the tab) and gives the browser one task to store it.
// - A trip comes when one draw stalls the main thread above `stallMs`, when the stalls of all draws of the page add up above `budgetMs`, or when a mark has no live owner.
// - A trip is a record in the local storage of the browser. The record stays until the user removes it.
// - Without a working local storage, the page cannot keep a mark, so it draws no diagram by itself.
// - When the user asks for the draws again, the page records that choice. Only a dead mark still trips that document.
// - When the page leaves during a gap of the main thread, the mark stays, so the next load finds a dead mark.

import { readLaunchConfig } from "../../config";

export const MARK_PREFIX = "mw-diagram-draw:";
export const TRIP_PREFIX = "mw-diagram-trip:";
export const ALLOW_PREFIX = "mw-diagram-allow:";
const PROBE_KEY = "mw-diagram-probe";
export const MAX_MARKS = 50;
export const MAX_TRIPS = 200;
/** A draw whose longest stall is above this time makes a trip. */
export const STALL_MS = 2000;
/** The sum of the stalls of all draws of one page load. A sum above this time makes a trip. */
export const BUDGET_MS = 4000;
// A gap that is later than this time (in addition to the tick) counts in the sum. Smaller gaps are noise.
const NOISE_MS = 50;
/** A stall above this many times `stallMs` trips also a document that the user allowed, and removes the choice. */
export const HARD_FACTOR = 5;
/** The time that the page gives the browser to store a mark before the draw starts. */
export const YIELD_MS = 30;
/** A mark that is older than this time is a dead draw, also when its tab answers: the render time limit is shorter. */
export const MARK_MAX_AGE_MS = 30_000;
/** Without a channel, a tab cannot say that it lives: a mark older than this time is a dead draw. */
const NO_CHANNEL_AGE_MS = 10_000;
// A tab that draws a normal diagram answers within the stall time. A tab that does not answer is frozen or dead.
const ANSWER_WAIT_MS = STALL_MS + 500;
const TICK_MS = 20;
// The page keeps the watch after the draw for the commit of the SVG into the page.
const SETTLE_MS = 100;
export const CHANNEL = "mw-diagram-draw";

/** A 53-bit hash of the source, as hexadecimal text. The same source always gives the same hash. */
export function sourceHash(source: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export interface Mark {
  hash: string;
  file: string;
  tab: string;
  at: number;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface BreakerEnv {
  /** The file id of the page configuration. */
  file: string;
  tab: string;
  storage: () => Storage | null;
  channel: ChannelLike | null;
  now: () => number;
  hidden: () => boolean;
  stallMs: number;
  budgetMs: number;
  yieldMs: number;
  answerWaitMs: number;
  /** The stall that trips also an allowed document. The default is `HARD_FACTOR` times `stallMs`. */
  hardMs?: number;
}

/** Values that the browser tests set in `window.__BN_DRAW_TUNING`. The page reads them only when the configuration has `testHooks`. */
export interface DrawTuning {
  stallMs?: number;
  budgetMs?: number;
  yieldMs?: number;
  /** A draw of a source with this text spins for `spinMs` milliseconds before Mermaid starts. */
  spinMarker?: string;
  spinMs?: number;
}

export function drawTuning(): DrawTuning {
  if (typeof document === "undefined" || readLaunchConfig().testHooks !== true) return {};
  return (globalThis as { __BN_DRAW_TUNING?: DrawTuning }).__BN_DRAW_TUNING ?? {};
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function safe<T>(action: () => T, otherwise: T): T {
  try {
    return action();
  } catch {
    return otherwise;
  }
}

/** A draw did not start because the page cannot write its mark. */
export class NotStoredError extends Error {
  constructor() {
    super("The mark of the draw cannot be stored.");
  }
}

export class DrawBreaker {
  private version = 0;
  private ready = false;
  private readonly listeners = new Set<() => void>();
  // Trips and choices that a storage that does not work could not keep.
  private readonly memoryTrips = new Set<string>();
  private readonly memoryAllowed = new Set<string>();
  private storable = true;
  // The sum of the stalls of all draws of this page load.
  private stallSum = 0;
  private readonly own = new Map<string, Mark>();
  private readonly finishing = new Set<Promise<void>>();
  private lastTick = 0;
  private tickHidden = false;
  private readonly gapResets = new Set<(before: number) => void>();
  // The longest gap that a running draw has seen. Firefox runs the timers and then `pagehide` when the user closes a frozen tab.
  private liveWorst = 0;
  /** The longest stall of a draw that ended, and the count of draws. The browser tests read it. */
  readonly stats = { worst: 0, sum: 0, draws: 0 };
  readonly inspected: Promise<void>;

  constructor(private readonly env: BreakerEnv) {
    const channel = env.channel;
    if (channel) {
      channel.onmessage = (event) => {
        const data = event.data as { type?: string } | null;
        if (data?.type !== "ping") return;
        // A ping names the tabs that it asks for. A tab answers also when its draw has just ended: it must not look dead.
        const asked = (data as { tabs?: unknown }).tabs;
        if (Array.isArray(asked) ? asked.includes(env.tab) : this.own.size > 0) channel.postMessage({ type: "pong", tab: env.tab });
      };
    }
    this.storable = this.probe();
    this.inspected = this.inspect().then(() => {
      this.ready = true;
      this.bump();
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  readonly snapshot = (): number => this.version;

  /** False until the page knows which marks of earlier draws are dead. The page draws no diagram before. */
  isReady(): boolean {
    return this.ready;
  }

  /** Tells each subscriber that the state changed, for example when another tab wrote a trip. */
  bump(): void {
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  isTripped(): boolean {
    return this.memoryTrips.has(this.env.file) || safe(() => this.env.storage()?.getItem(TRIP_PREFIX + this.env.file) != null, false);
  }

  /** True when the user asked to draw the diagrams of this document again: the stall rules do not trip it. */
  isAllowed(): boolean {
    return this.memoryAllowed.has(this.env.file) || safe(() => this.env.storage()?.getItem(ALLOW_PREFIX + this.env.file) != null, false);
  }

  /** False when the page cannot write a mark. Then no draw is safe, and the page draws only on a click. */
  canStore(): boolean {
    return this.storable;
  }

  /** True when the page must not draw a diagram by itself. */
  holds(): boolean {
    return this.isTripped() || !this.storable;
  }

  isHidden(): boolean {
    return this.env.hidden();
  }

  /** Resolves when the page is visible. A hidden page draws no diagram. */
  async whenVisible(): Promise<void> {
    while (this.env.hidden()) {
      await new Promise<void>((resolve) => {
        const off = this.subscribe(() => {
          off();
          resolve();
        });
      });
    }
  }

  private probe(): boolean {
    return safe(() => {
      const store = this.env.storage();
      if (!store) return false;
      store.setItem(PROBE_KEY, "1");
      store.removeItem(PROBE_KEY);
      return true;
    }, false);
  }

  private write(prefix: string, file: string, memory: Set<string>): void {
    const wrote = safe(() => {
      const store = this.env.storage();
      if (!store) return false;
      store.setItem(prefix + file, String(this.env.now()));
      this.prune(store, prefix);
      return true;
    }, false);
    if (!wrote) memory.add(file);
  }

  private erase(prefix: string, file: string, memory: Set<string>): void {
    memory.delete(file);
    safe(() => this.env.storage()?.removeItem(prefix + file), undefined);
  }

  trip(file: string = this.env.file): void {
    this.write(TRIP_PREFIX, file, this.memoryTrips);
    // A draw that the user forces after a trip counts for itself.
    this.stallSum = 0;
    this.bump();
  }

  clearTrip(): void {
    this.erase(TRIP_PREFIX, this.env.file, this.memoryTrips);
    this.bump();
  }

  /** The user asks for the draws of this document again: the trip goes out, and the stall rules do not trip this document any more. */
  allowDraws(): void {
    this.erase(TRIP_PREFIX, this.env.file, this.memoryTrips);
    this.write(ALLOW_PREFIX, this.env.file, this.memoryAllowed);
    this.stallSum = 0;
    this.bump();
  }

  private prune(store: Storage, prefix: string): void {
    const records: [string, number][] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith(prefix)) records.push([key, Number(store.getItem(key)) || 0]);
    }
    records.sort((a, b) => a[1] - b[1]);
    for (const [key] of records.slice(0, Math.max(0, records.length - MAX_TRIPS))) store.removeItem(key);
  }

  private ownKey = (): string => MARK_PREFIX + this.env.tab;

  // One key for each tab: two tabs never write the same key.
  private saveOwn(): boolean {
    return safe(() => {
      const store = this.env.storage();
      if (!store) return false;
      if (this.own.size === 0) store.removeItem(this.ownKey());
      else store.setItem(this.ownKey(), JSON.stringify([...this.own.values()].slice(-MAX_MARKS)));
      return true;
    }, false);
  }

  private foreignMarks(): Mark[] {
    const found: Mark[] = [];
    safe(() => {
      const store = this.env.storage();
      if (!store) return;
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith(MARK_PREFIX) && key !== this.ownKey()) keys.push(key);
      }
      for (const key of keys) {
        const list = safe(() => JSON.parse(store.getItem(key) ?? "[]") as unknown, []);
        const marks = (Array.isArray(list) ? list : []).filter(
          (item): item is Mark => typeof item === "object" && item !== null && typeof (item as Mark).file === "string" && typeof (item as Mark).tab === "string" && typeof (item as Mark).at === "number",
        );
        if (marks.length === 0) store.removeItem(key);
        else found.push(...marks);
      }
    }, undefined);
    return found;
  }

  private forget(marks: Mark[]): void {
    safe(() => {
      const store = this.env.storage();
      if (!store) return;
      for (const tab of new Set(marks.map((mark) => mark.tab))) store.removeItem(MARK_PREFIX + tab);
    }, undefined);
  }

  /** The tabs among `tabs` that answer on the channel, or, with no channel, the tabs whose mark is young. */
  private answering(young: Mark[]): Promise<Set<string>> {
    const channel = this.env.channel;
    const tabs = new Set(young.map((mark) => mark.tab));
    if (tabs.size === 0) return Promise.resolve(tabs);
    if (!channel) return Promise.resolve(new Set(young.filter((mark) => this.env.now() - mark.at <= NO_CHANNEL_AGE_MS).map((mark) => mark.tab)));
    return new Promise((resolve) => {
      const alive = new Set<string>();
      const previous = channel.onmessage;
      const finish = () => {
        clearTimeout(timer);
        channel.onmessage = previous;
        resolve(alive);
      };
      const timer = setTimeout(finish, this.env.answerWaitMs);
      channel.onmessage = (event) => {
        previous?.(event);
        const data = event.data as { type?: string; tab?: string } | null;
        if (data?.type === "pong" && typeof data.tab === "string" && tabs.has(data.tab)) {
          alive.add(data.tab);
          if (alive.size === tabs.size) finish();
        }
      };
      channel.postMessage({ type: "ping", tabs: [...tabs] });
    });
  }

  // A mark of another tab: its draw is alive when its tab answers and the mark is young. Else the draw never ended, and its file gets a trip.
  private async inspect(): Promise<void> {
    const foreign = this.foreignMarks();
    if (foreign.length === 0) return;
    const young = foreign.filter((mark) => this.env.now() - mark.at <= MARK_MAX_AGE_MS);
    const alive = await this.answering(young);
    // A tab that ended its draw while the page waited removed its mark: that mark is not dead.
    const stored = new Set(this.foreignMarks().map((mark) => `${mark.tab}:${mark.hash}:${mark.at}`));
    const dead = foreign.filter((mark) => (!alive.has(mark.tab) || !young.includes(mark)) && stored.has(`${mark.tab}:${mark.hash}:${mark.at}`));
    if (dead.length === 0) return;
    this.forget(dead);
    for (const file of new Set(dead.map((mark) => mark.file))) {
      this.erase(ALLOW_PREFIX, file, this.memoryAllowed);
      this.trip(file);
    }
  }

  /** Waits until the finish of each draw that `run` started. A test calls it. */
  async idle(): Promise<void> {
    while (this.finishing.size > 0) await Promise.all([...this.finishing]);
  }

  // The stall of the main thread: a timer tick that comes late means that a task held the thread. Gives the longest gap and the sum of the gaps above the noise.
  private watch(counted: boolean): () => number {
    let last = performance.now();
    this.lastTick = last;
    let worst = 0;
    // A tab in the background gets timer ticks once for each second or less: a gap that starts in the background does not measure the draw.
    let wasHidden = this.env.hidden();
    this.tickHidden = wasHidden;
    const measure = (now = performance.now()) => {
      if (!wasHidden) {
        const late = now - last - TICK_MS;
        worst = Math.max(worst, late);
        if (late > NOISE_MS && counted) this.stallSum += late;
      }
      this.liveWorst = Math.max(this.liveWorst, worst);
      wasHidden = this.env.hidden();
      this.tickHidden = wasHidden;
      last = now;
      this.lastTick = now;
    };
    const skipGap = (before: number) => {
      measure(before);
      last = performance.now();
      this.lastTick = last;
    };
    this.gapResets.add(skipGap);
    const timer = setInterval(() => measure(), TICK_MS);
    return () => {
      clearInterval(timer);
      measure();
      this.gapResets.delete(skipGap);
      return worst;
    };
  }

  /** Call it in the task that follows a call that the user holds open, for example `window.print()`. `before` is the time just before that call: a stall up to `before` still counts, and the wait of the user does not. */
  ignoreGap(before: number): void {
    for (const skip of this.gapResets) skip(before);
    this.lastTick = performance.now();
  }

  private overrun(worst: number, extra = 0, hard = true): boolean {
    if (hard && worst > (this.env.hardMs ?? this.env.stallMs * HARD_FACTOR)) return true;
    return !this.isAllowed() && (worst > this.env.stallMs || this.stallSum + extra > this.env.budgetMs);
  }

  private tripNow(): void {
    this.erase(ALLOW_PREFIX, this.env.file, this.memoryAllowed);
    this.trip();
  }

  /**
   * Runs one draw. It writes the mark, gives the browser one task to store it, runs `job`, and measures the stall until the SVG is in the page.
   * A stall above `stallMs`, or a sum above `budgetMs`, makes a trip. The mark goes out when the draw ends with a result or an error.
   * When the page cannot write the mark, the draw does not start, unless `force` is set (the user asked for it).
   * A draw that the user asked for (a print, an export) sets `counted` to false: its stalls stay out of the sum, and only the stall limit of one draw holds.
   */
  async run<T>(source: string, job: () => Promise<T>, force = false, counted = true): Promise<T> {
    const hash = sourceHash(source);
    this.own.set(hash, { hash, file: this.env.file, tab: this.env.tab, at: this.env.now() });
    this.lastTick = performance.now();
    this.tickHidden = this.env.hidden();
    if (!this.saveOwn() && !force) {
      this.own.delete(hash);
      this.storable = false;
      this.bump();
      throw new NotStoredError();
    }
    let stop = () => 0;
    const finish = async () => {
      await sleep(SETTLE_MS);
      const worst = stop();
      this.stats.worst = Math.max(this.stats.worst, worst);
      this.stats.sum = this.stallSum;
      this.stats.draws++;
      if (this.overrun(worst)) this.tripNow();
      this.own.delete(hash);
      this.saveOwn();
      if (this.own.size === 0) this.liveWorst = 0;
    };
    try {
      await sleep(this.env.yieldMs);
      // The watch starts after the yield: a task of the page that is not this draw does not count.
      stop = this.watch(counted);
      return await job();
    } finally {
      const done = finish().finally(() => this.finishing.delete(done));
      this.finishing.add(done);
    }
  }

  /**
   * The page leaves. It runs on the thread, so no sync draw is in progress: the gap since the last tick is a stall that ended at the leave.
   * The gap counts in the sum. A page that leaves after a gap above `stallMs` keeps its mark: the next load finds a dead mark and trips, also in an allowed document.
   */
  leave(): void {
    if (this.own.size === 0) return;
    // A tab in the background gets late ticks, so its gap says nothing.
    const gap = this.tickHidden ? 0 : Math.max(0, performance.now() - this.lastTick - TICK_MS);
    // An allowed document keeps its mark above `stallMs`: the next load trips it and removes the choice.
    const tripped = this.overrun(Math.max(gap, this.liveWorst), gap > NOISE_MS ? gap : 0, false);
    if (tripped) this.trip();
    else if (gap > this.env.stallMs || this.liveWorst > this.env.stallMs) return;
    this.own.clear();
    this.saveOwn();
  }

  /** Removes the listeners of the breaker. A test calls it. */
  dispose(): void {
    if (this.env.channel) {
      this.env.channel.onmessage = null;
      this.env.channel.close();
    }
  }
}

function realEnv(): BreakerEnv {
  const tuning = drawTuning();
  const channel = safe(() => (typeof BroadcastChannel === "function" ? (new BroadcastChannel(CHANNEL) as unknown as ChannelLike) : null), null);
  const stallMs = typeof tuning.stallMs === "number" && tuning.stallMs >= 1 ? tuning.stallMs : STALL_MS;
  return {
    file: readLaunchConfig().fileId ?? "",
    tab: safe(() => crypto.randomUUID(), Math.random().toString(36).slice(2)),
    storage: () => safe(() => globalThis.localStorage ?? null, null),
    channel,
    now: () => Date.now(),
    hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
    stallMs,
    budgetMs: typeof tuning.budgetMs === "number" && tuning.budgetMs >= 1 ? tuning.budgetMs : BUDGET_MS,
    yieldMs: typeof tuning.yieldMs === "number" && tuning.yieldMs >= 0 ? tuning.yieldMs : YIELD_MS,
    answerWaitMs: stallMs === STALL_MS ? ANSWER_WAIT_MS : stallMs + 500,
  };
}

let current: DrawBreaker | undefined;
let removeListeners: (() => void) | undefined;

/** The one breaker of the page. */
export function drawBreaker(): DrawBreaker {
  if (current) return current;
  const breaker = new DrawBreaker(realEnv());
  current = breaker;
  if (typeof document !== "undefined" && readLaunchConfig().testHooks === true) (globalThis as { __bnDrawBreaker?: DrawBreaker }).__bnDrawBreaker = breaker;
  if (typeof addEventListener === "function") {
    const leave = () => breaker.leave();
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(TRIP_PREFIX) || event.key.startsWith(ALLOW_PREFIX)) breaker.bump();
    };
    addEventListener("pagehide", leave);
    addEventListener("storage", changed);
    const visible = () => breaker.bump();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
    removeListeners = () => {
      removeEventListener("pagehide", leave);
      removeEventListener("storage", changed);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    };
  }
  return breaker;
}

/** For a test: forgets the breaker of the page. The next call of `drawBreaker` makes a new one. */
export function resetDrawBreaker(): void {
  current?.dispose();
  removeListeners?.();
  current = undefined;
  removeListeners = undefined;
}
