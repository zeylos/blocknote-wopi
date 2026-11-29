import type { TextKey } from "./i18n";

export interface ReasonNotice {
  /** `conflict` has the choice buttons when the page can write. `save-stalled` has none. */
  kind: "conflict" | "save-stalled";
  key: TextKey;
  readOnlyKey: TextKey;
  copy: boolean;
}

const STALLED = (key: TextKey, copy: boolean): ReasonNotice => ({ kind: "save-stalled", key, readOnlyKey: key, copy });

const GENERIC_CONFLICT: ReasonNotice = { kind: "conflict", key: "conflict", readOnlyKey: "conflictReadOnly", copy: false };

const BY_REASON: Record<string, ReasonNotice> = {
  "host-changed": GENERIC_CONFLICT,
  "foreign-lock": { kind: "conflict", key: "conflictForeignLock", readOnlyKey: "conflictForeignLockReadOnly", copy: false },
  "no-write-access": STALLED("saveNoWriteAccess", true),
  "access-lost": STALLED("saveAccessLost", true),
  "too-large": STALLED("saveTooLarge", true),
  "host-error": STALLED("saveHostError", false),
};

const GENERIC_STALLED = STALLED("saveStalled", false);

/**
 * The notice for the state of the room. A reason that the page does not know, or no reason, gives the text
 * of the flags alone. A conflict reason with no conflict flag gives no choice: nothing is there to resolve.
 */
export function reasonNotice(state: { inConflict: boolean; saveStalled: boolean; reason?: string }): ReasonNotice | null {
  const known = state.reason ? BY_REASON[state.reason] : undefined;
  if (state.inConflict) return known ?? GENERIC_CONFLICT;
  if (known && known.kind !== "conflict") return known;
  return state.saveStalled || state.reason ? GENERIC_STALLED : null;
}

/** True when the room names a reason or a flag that stops the save. The label must not say "saved". */
export const saveBlocked = (state: { inConflict: boolean; saveStalled: boolean; reason?: string }): boolean =>
  state.inConflict || state.saveStalled || !!state.reason;
