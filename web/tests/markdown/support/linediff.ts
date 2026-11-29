export interface LineDiff {
  removed: number;
  added: number;
  sourceLines: number;
  outputLines: number;
  /** Removed lines divided by source lines. */
  share: number;
  /** The line count changes by more than 20 %. */
  bigChange: boolean;
}

function lines(text: string): string[] {
  const parts = text.replace(/\r\n/g, "\n").split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function lcsLength(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const ids = new Map<string, number>();
  const toIds = (list: string[]) => Uint32Array.from(list, (line) => ids.get(line) ?? (ids.set(line, ids.size), ids.size - 1));
  const x = toIds(a);
  const y = toIds(b);
  let prev = new Uint32Array(y.length + 1);
  let cur = new Uint32Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      cur[j] = x[i - 1] === y[j - 1] ? (prev[j - 1] as number) + 1 : Math.max(prev[j] as number, cur[j - 1] as number);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[y.length] as number;
}

export function lineDiff(source: string, output: string): LineDiff {
  const a = lines(source);
  const b = lines(output);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const common = lcsLength(a.slice(start, endA), b.slice(start, endB));
  const removed = endA - start - common;
  const added = endB - start - common;
  return {
    removed,
    added,
    sourceLines: a.length,
    outputLines: b.length,
    share: a.length ? removed / a.length : 0,
    bigChange: Math.abs(b.length - a.length) / Math.max(a.length, 1) > 0.2,
  };
}
