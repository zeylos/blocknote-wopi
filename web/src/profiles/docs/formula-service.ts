import { readLaunchConfig } from "../../config";
import { MAX_MARKUP_CHARS, isReady, type FormulaMessage, type FormulaRequest } from "./formula-protocol";

// The page draws formulas in a worker. The worker holds KaTeX and nothing else. A formula that does not answer in time
// ends the worker, and the page shows the source text. The cost of all drawn formulas (markup and paint) has one budget.

/** The part of `Worker` that the service uses. A test gives a fake one. */
export interface FormulaWorkerLike {
  onmessage: ((event: { data: FormulaMessage }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
  postMessage(message: FormulaRequest): void;
  terminate(): void;
}

export interface FormulaOptions {
  /** The time that the worker has for one formula, in ms. */
  timeoutMs: number;
  /** The time that a new worker has to say that it is ready, in ms. */
  startMs: number;
  /** The most cost of all drawn formulas, in characters: the markup length plus the paint estimate of the worker. */
  budgetChars: number;
  /** The memo of finished renders: most entries and most characters. */
  memoEntries: number;
  memoChars: number;
  /** One flush gives at most this many results, or this many characters, to the nodes. The next flush is a new task. */
  flushCount: number;
  flushChars: number;
  /** The worker gets no new formula while the answers that wait for a flush hold more than this. */
  bufferChars: number;
  /** The most sources that the page remembers as too slow. */
  slowEntries: number;
  createWorker: () => FormulaWorkerLike;
}

export const DEFAULT_OPTIONS: Omit<FormulaOptions, "createWorker"> = {
  timeoutMs: 500,
  startMs: 10_000,
  budgetChars: 1_500_000,
  memoEntries: 1_000,
  memoChars: 2_000_000,
  flushCount: 25,
  flushChars: 100_000,
  bufferChars: 400_000,
  slowEntries: 500,
};

/** A finished render. */
export interface Result {
  /** The markup, with an empty text when the render has no markup. */
  html: string;
  /** What the markup takes from the budget. */
  cost: number;
  error?: string;
  large?: boolean;
}

export type FormulaState =
  /** The node does not want a drawing. */
  | { kind: "idle" }
  /** The request waits. `html` is the last good markup of the node, or an empty text. */
  | { kind: "pending"; html: string }
  | { kind: "drawn"; html: string }
  /** The source does not render. `html` is the last good markup of the node, or an empty text. */
  | { kind: "error"; message: string; html: string }
  | { kind: "large" }
  /** The worker did not answer in time, or it failed on this source. */
  | { kind: "slow" }
  /** All the budget is in use. The node draws when budget comes back. */
  | { kind: "budget" }
  /** The browser has no worker for formulas. */
  | { kind: "unavailable" };

const IDLE: FormulaState = { kind: "idle" };
const keyOf = (source: string, inline: boolean): string => `${inline ? "i" : "b"}${source}`;

interface Entry {
  key: string;
  source: string;
  inline: boolean;
  waiters: Set<Slot>;
}

interface InFlight {
  id: number;
  entry: Entry;
  timer: ReturnType<typeof setTimeout>;
}

/** The place of one node in the service. It holds the request of the node and the budget that the node uses. */
export class Slot {
  state: FormulaState = IDLE;
  key = "";
  entry: Entry | null = null;
  /** The cost of the markup that this node holds in the DOM and in the budget. */
  held = 0;
  /** The finished render that waits for budget. */
  starved: Result | null = null;
  html = "";
  closed = false;

  constructor(
    readonly owner: FormulaRenderer,
    private readonly emit: (state: FormulaState) => void,
  ) {}

  /** The node wants the drawing of this source. The same call again changes nothing. */
  want(source: string, inline: boolean): void {
    this.owner.want(this, source, inline);
  }

  /** The node wants no drawing: the request ends and the budget comes back. */
  idle(): void {
    this.owner.idle(this);
  }

  /** The node goes away. */
  close(): void {
    this.owner.close(this);
  }

  set(state: FormulaState): void {
    if (this.closed || sameState(this.state, state)) return;
    this.state = state;
    this.emit(state);
  }
}

function sameState(a: FormulaState, b: FormulaState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "pending" || a.kind === "drawn") return a.html === (b as typeof a).html;
  if (a.kind === "error") return a.html === (b as typeof a).html && a.message === (b as typeof a).message;
  return true;
}

export class FormulaRenderer {
  readonly options: FormulaOptions;
  private readonly memo = new Map<string, Result>();
  private memoChars = 0;
  private readonly slow = new Set<string>();
  private readonly queue = new Map<string, Entry>();
  private readonly starved = new Set<Slot>();
  private readonly buffer: { entry: Entry; result: Result }[] = [];
  private bufferChars = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private worker: FormulaWorkerLike | null = null;
  private ready = false;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private inflight: InFlight | null = null;
  private broken = false;
  private sequence = 0;
  private used = 0;
  private retrying = false;
  /** The count of workers that the service ended for a formula. For a test and for the console of a developer. */
  terminated = 0;
  started = 0;

  constructor(options: FormulaOptions) {
    this.options = options;
  }

  open(emit: (state: FormulaState) => void): Slot {
    return new Slot(this, emit);
  }

  /** The cost of the markup that the nodes hold now. */
  get budgetUsed(): number {
    return this.used;
  }

  /** The finished render of a source, or undefined. It starts no work. */
  peek(source: string, inline: boolean): Result | undefined {
    return this.memo.get(keyOf(source, inline));
  }

  clearMemo(): void {
    this.memo.clear();
    this.memoChars = 0;
  }

  isSlow(source: string, inline: boolean): boolean {
    return this.slow.has(keyOf(source, inline));
  }

  /** Ends the worker and all the work. For a test and for a change of the options. */
  dispose(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.killWorker();
    for (const entry of this.queue.values()) entry.waiters.clear();
    this.queue.clear();
    this.buffer.length = 0;
    this.bufferChars = 0;
    this.starved.clear();
  }

  want(slot: Slot, source: string, inline: boolean): void {
    if (slot.closed) return;
    const key = keyOf(source, inline);
    if (key === slot.key && slot.state.kind !== "idle") return;
    this.detach(slot);
    slot.key = key;
    if (this.slow.has(key)) return this.finish(slot, SLOW);
    if (this.broken) return this.finish(slot, UNAVAILABLE);
    const known = this.memo.get(key);
    if (known) return this.apply(slot, known);
    slot.set({ kind: "pending", html: slot.html });
    let entry = this.queue.get(key) ?? (this.inflight?.entry.key === key ? this.inflight.entry : undefined);
    if (!entry) {
      entry = { key, source, inline, waiters: new Set() };
      this.queue.set(key, entry);
    }
    entry.waiters.add(slot);
    slot.entry = entry;
    this.pump();
  }

  idle(slot: Slot): void {
    this.detach(slot);
    slot.key = "";
    this.giveBack(slot);
    slot.set(IDLE);
  }

  close(slot: Slot): void {
    if (slot.closed) return;
    this.detach(slot);
    this.giveBack(slot);
    slot.closed = true;
  }

  private detach(slot: Slot): void {
    this.starved.delete(slot);
    slot.starved = null;
    const entry = slot.entry;
    slot.entry = null;
    if (!entry) return;
    entry.waiters.delete(slot);
    if (entry.waiters.size === 0 && this.queue.get(entry.key) === entry) this.queue.delete(entry.key);
  }

  private giveBack(slot: Slot): void {
    const held = slot.held;
    slot.held = 0;
    slot.html = "";
    if (held === 0) return;
    this.used -= held;
    this.retryStarved();
  }

  // A node in the state `budget` draws when budget comes back, in the order of its request.
  private retryStarved(): void {
    if (this.retrying) return;
    this.retrying = true;
    try {
      for (const slot of [...this.starved]) {
        if (this.used >= this.options.budgetChars) break;
        const result = slot.starved;
        this.starved.delete(slot);
        if (result) this.apply(slot, result);
      }
    } finally {
      this.retrying = false;
    }
  }

  private finish(slot: Slot, state: FormulaState): void {
    this.giveBack(slot);
    slot.set(state);
  }

  /** Gives a finished render to a node. The node takes budget for markup and gives back the budget of its old markup. */
  private apply(slot: Slot, result: Result): void {
    if (slot.closed) return;
    if (result.large) return this.finish(slot, LARGE);
    if (result.error !== undefined) return void slot.set({ kind: "error", message: result.error, html: slot.html });
    const size = result.cost;
    if (this.used - slot.held + size > this.options.budgetChars) {
      this.giveBack(slot);
      slot.starved = result;
      this.starved.add(slot);
      slot.set(BUDGET);
      return;
    }
    this.used += size - slot.held;
    slot.held = size;
    slot.html = result.html;
    slot.set({ kind: "drawn", html: result.html });
  }

  private remember(key: string, result: Result): void {
    this.memo.set(key, result);
    this.memoChars += key.length + result.html.length;
    for (const [oldest, old] of this.memo) {
      if (this.memo.size <= this.options.memoEntries && this.memoChars <= this.options.memoChars) break;
      this.memo.delete(oldest);
      this.memoChars -= oldest.length + old.html.length;
    }
  }

  private markSlow(key: string): void {
    this.slow.add(key);
    if (this.slow.size > this.options.slowEntries) this.slow.delete(this.slow.values().next().value as string);
  }

  private startWorker(): void {
    let worker: FormulaWorkerLike;
    try {
      worker = this.options.createWorker();
    } catch {
      return this.breakDown();
    }
    this.worker = worker;
    this.ready = false;
    this.started++;
    worker.onmessage = (event) => this.onMessage(worker, event.data);
    worker.onerror = () => this.onFailure(worker);
    worker.onmessageerror = () => this.onFailure(worker);
    this.startTimer = setTimeout(() => {
      if (this.worker === worker && !this.ready) this.breakDown();
    }, this.options.startMs);
  }

  private killWorker(): void {
    clearTimeout(this.startTimer);
    if (this.inflight) clearTimeout(this.inflight.timer);
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    try {
      worker.terminate();
    } catch {
      // A worker that cannot end is out of the page anyway.
    }
  }

  /** No worker can run in this page. All the waiting nodes show the source. */
  private breakDown(): void {
    this.broken = true;
    this.killWorker();
    const waiting = new Set<Slot>();
    for (const entry of [...this.queue.values(), ...(this.inflight ? [this.inflight.entry] : [])]) for (const slot of entry.waiters) waiting.add(slot);
    for (const { entry } of this.buffer) for (const slot of entry.waiters) waiting.add(slot);
    this.inflight = null;
    this.queue.clear();
    this.buffer.length = 0;
    this.bufferChars = 0;
    for (const slot of waiting) {
      slot.entry = null;
      this.finish(slot, UNAVAILABLE);
    }
  }

  private onMessage(worker: FormulaWorkerLike, message: FormulaMessage): void {
    if (worker !== this.worker || typeof message !== "object" || message === null) return;
    if (isReady(message)) {
      this.ready = true;
      clearTimeout(this.startTimer);
      return this.pump();
    }
    const inflight = this.inflight;
    if (!inflight || message.id !== inflight.id) return;
    clearTimeout(inflight.timer);
    this.inflight = null;
    let result: Result;
    if (message.ok && typeof message.markup === "string") {
      const cost = typeof message.cost === "number" && message.cost >= message.markup.length ? message.cost : message.markup.length;
      result = cost > MAX_MARKUP_CHARS ? { html: "", cost: 0, large: true } : { html: message.markup, cost };
    } else if (!message.ok && message.reason === "large") result = { html: "", cost: 0, large: true };
    else result = { html: "", cost: 0, error: message.ok ? "The worker sent a wrong answer." : String(message.message ?? "The formula cannot be shown.") };
    this.buffer.push({ entry: inflight.entry, result });
    this.bufferChars += result.html.length;
    this.scheduleFlush();
    this.pump();
  }

  // A worker that fails while it holds a formula ended on that formula. A worker that fails before it is ready cannot start.
  private onFailure(worker: FormulaWorkerLike): void {
    if (worker !== this.worker) return;
    if (!this.ready) return this.breakDown();
    this.onTimeout();
  }

  private onTimeout(): void {
    const inflight = this.inflight;
    this.inflight = null;
    this.killWorker();
    if (inflight) {
      this.terminated++;
      this.markSlow(inflight.entry.key);
      for (const slot of [...inflight.entry.waiters]) {
        slot.entry = null;
        this.finish(slot, SLOW);
      }
      inflight.entry.waiters.clear();
    }
    this.pump();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 0);
  }

  private flush(): void {
    let count = 0;
    let chars = 0;
    while (this.buffer.length > 0 && count < this.options.flushCount && chars < this.options.flushChars) {
      const { entry, result } = this.buffer.shift()!;
      this.bufferChars -= result.html.length;
      count++;
      chars += result.html.length;
      this.remember(entry.key, result);
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const slot of waiters) {
        slot.entry = null;
        this.apply(slot, result);
      }
    }
    if (this.buffer.length > 0) this.scheduleFlush();
    this.pump();
  }

  private pump(): void {
    if (this.inflight || this.broken || this.queue.size === 0 || this.bufferChars >= this.options.bufferChars) return;
    if (!this.worker) return this.startWorker();
    if (!this.ready) return;
    const [key, entry] = this.queue.entries().next().value as [string, Entry];
    this.queue.delete(key);
    const id = ++this.sequence;
    const timer = setTimeout(() => this.onTimeout(), this.options.timeoutMs);
    this.inflight = { id, entry, timer };
    try {
      this.worker.postMessage({ id, source: entry.source, displayMode: !entry.inline });
    } catch {
      this.onTimeout();
    }
  }
}

const SLOW: FormulaState = { kind: "slow" };
const LARGE: FormulaState = { kind: "large" };
const BUDGET: FormulaState = { kind: "budget" };
const UNAVAILABLE: FormulaState = { kind: "unavailable" };

// The browser tests set `window.__BN_FORMULA_TUNING` before the page loads, for example `{ timeoutMs: 40 }`. The page reads it only when the configuration has `testHooks`.
interface Tuning {
  timeoutMs?: number;
  budgetChars?: number;
}

function tuned(): Partial<FormulaOptions> {
  if (typeof document === "undefined" || readLaunchConfig().testHooks !== true) return {};
  const raw = (globalThis as { __BN_FORMULA_TUNING?: Tuning }).__BN_FORMULA_TUNING;
  const out: Partial<FormulaOptions> = {};
  if (raw && typeof raw.timeoutMs === "number" && raw.timeoutMs >= 1) out.timeoutMs = raw.timeoutMs;
  if (raw && typeof raw.budgetChars === "number" && raw.budgetChars >= 1) out.budgetChars = raw.budgetChars;
  return out;
}

function defaultWorker(): FormulaWorkerLike {
  if (typeof Worker === "undefined") throw new Error("This browser has no worker.");
  return new Worker(new URL("./katex.worker.ts", import.meta.url), { type: "module" }) as unknown as FormulaWorkerLike;
}

let current: FormulaRenderer | undefined;

/** The one service of the page. It makes no worker until a node asks for a formula. */
export function formulaRenderer(): FormulaRenderer {
  current ??= new FormulaRenderer({ ...DEFAULT_OPTIONS, ...tuned(), createWorker: defaultWorker });
  return current;
}

/** For a test: ends the old service and makes a new one with these options. */
export function configureFormulas(options: Partial<FormulaOptions> = {}): FormulaRenderer {
  current?.dispose();
  current = new FormulaRenderer({ ...DEFAULT_OPTIONS, createWorker: defaultWorker, ...options });
  return current;
}
