import * as Y from "yjs";

// An empty Yjs update: no struct and no delete set.
const EMPTY_UPDATE = [0, 0];

export function isEmptyUpdate(update: Uint8Array): boolean {
  return update.length === 2 && update[0] === EMPTY_UPDATE[0] && update[1] === EMPTY_UPDATE[1];
}

export interface Packable {
  update: Uint8Array;
  local: number;
}

/**
 * Groups updates in order so that each group fits `maxBytes`, and merges each group into one update.
 * An input update is whole (the update of one edit, or a merge of whole edits), and the function never cuts one.
 * An input above `maxBytes` stays alone. A group whose merge is above `maxBytes` goes out as its own updates.
 */
export function packUpdates(items: readonly Packable[], maxBytes: number): Packable[] {
  const out: Packable[] = [];
  let group: Packable[] = [];
  let size = 0;
  const close = () => {
    if (group.length === 0) return;
    const merged = group.length > 1 ? Y.mergeUpdates(group.map((g) => g.update)) : group[0]!.update;
    if (group.length > 1 && merged.length > maxBytes) out.push(...group.map(({ update, local }) => ({ update, local })));
    else out.push({ update: merged, local: Math.max(...group.map((g) => g.local)) });
    group = [];
    size = 0;
  };
  for (const item of items) {
    if (group.length > 0 && size + item.update.length > maxBytes) close();
    group.push(item);
    size += item.update.length;
  }
  close();
  return out;
}

/**
 * Applies `update` to `doc` and tells whether the state vector or the delete set changed.
 * An update that holds only known deletes is not empty in bytes, and it changes nothing.
 */
export function addsToDoc(doc: Y.Doc, update: Uint8Array): boolean {
  const before = Y.snapshot(doc);
  Y.applyUpdate(doc, update);
  return !Y.equalSnapshots(before, Y.snapshot(doc));
}
