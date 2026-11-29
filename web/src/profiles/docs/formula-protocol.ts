// The messages between the page and the formula worker. This file holds no KaTeX: the page imports it.

/** The largest cost of one formula, in characters. A formula above it shows the source. */
export const MAX_MARKUP_CHARS = 100_000;

/** The cost of a drawn formula is its markup length plus this many characters for each em² of paint. */
export const COST_PER_EM2 = 50;

export interface FormulaRequest {
  id: number;
  source: string;
  displayMode: boolean;
}

export type FormulaReply =
  | {
      id: number;
      ok: true;
      markup: string;
      /** The markup length plus the paint estimate. The budget of the page counts it. */
      cost: number;
    }
  | {
      id: number;
      ok: false;
      /** `invalid`: KaTeX refuses the source, or throws. `large`: the cost is above `MAX_MARKUP_CHARS`. */
      reason: "invalid" | "large";
      message?: string;
    };

/** The worker sends this one time, when it can answer. */
export interface FormulaReady {
  ready: true;
}

export type FormulaMessage = FormulaReply | FormulaReady;

export const isReady = (message: FormulaMessage): message is FormulaReady => "ready" in message;
