export class Losses {
  private readonly counts = new Map<string, number>();

  add(key: string, count = 1): void {
    if (count > 0) this.counts.set(key, (this.counts.get(key) ?? 0) + count);
  }

  list(): Array<{ key: string; count: number }> {
    return [...this.counts].map(([key, count]) => ({ key, count }));
  }
}
