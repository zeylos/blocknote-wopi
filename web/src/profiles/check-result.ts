import type { CheckItem, CheckResult, ChangeKind } from "./types";

export const CHANGE_KINDS = [
  "structure",
  "lost",
  "added",
  "text",
  "code",
  "link",
  "inline",
  "math-form",
  "task",
  "alert",
  "align",
  "align-left",
  "columns",
  "unstable",
  "failed",
] as const;

/** The kinds that a `mild` result holds: the host reads the saved file as it reads the original. */
export const MILD_KINDS: ReadonlySet<ChangeKind> = new Set<ChangeKind>(["align-left", "math-form"]);

const MAX_STORED_ITEMS = 5;
const MAX_COUNT = 10_000_000;
const MAX_LABEL_LENGTH = 200;
const CLASSES = ["none", "mild", "risky", "unchecked"] as const;
const REASONS = ["too-slow", "failed"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
const has = (list: readonly string[], value: unknown): boolean => typeof value === "string" && list.includes(value);
const label = (value: unknown): string | undefined | null => (value === undefined ? undefined : typeof value === "string" ? value.slice(0, MAX_LABEL_LENGTH) : null);

function validItem(value: unknown): CheckItem | undefined {
  if (!isRecord(value) || !has(CHANGE_KINDS, value["kind"])) return undefined;
  const line = value["line"];
  if (line !== null && !isCount(line)) return undefined;
  const from = label(value["from"]);
  const to = label(value["to"]);
  if (from === null || to === null) return undefined;
  const item: CheckItem = { kind: value["kind"] as ChangeKind, line };
  if (from !== undefined) item.from = from as CheckItem["from"];
  if (to !== undefined) item.to = to as CheckItem["to"];
  return item;
}

/**
 * The shape of a stored check result, or undefined. A writer can store any JSON, so the page must read it with this
 * function. The function builds a new object: it copies no unknown key.
 */
export function validCheckResult(value: unknown): CheckResult | undefined {
  if (!isRecord(value) || !has(CLASSES, value["class"])) return undefined;
  switch (value["class"]) {
    case "none":
      return { class: "none" };
    case "unchecked":
      return has(REASONS, value["reason"]) ? { class: "unchecked", reason: value["reason"] as "too-slow" | "failed" } : undefined;
    default: {
      const raw = value["items"];
      const total = value["total"];
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_STORED_ITEMS || !isCount(total) || total < raw.length) return undefined;
      const items: CheckItem[] = [];
      for (const entry of raw as unknown[]) {
        const item = validItem(entry);
        if (!item) return undefined;
        items.push(item);
      }
      const mild = items.filter((item) => MILD_KINDS.has(item.kind)).length;
      if (value["class"] === "mild" ? mild !== items.length : mild === items.length) return undefined;
      return { class: value["class"] as "mild" | "risky", items, total };
    }
  }
}
