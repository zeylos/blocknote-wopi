// jsdom lacks some layout APIs that ProseMirror calls. These stubs return empty geometry.
export function installDomPolyfills(): void {
  const doc = document as Document & { elementFromPoint?: unknown };
  if (!doc.elementFromPoint) doc.elementFromPoint = () => null;
  const range = window.Range.prototype as Range & { getClientRects?: unknown; getBoundingClientRect?: unknown };
  if (!range.getClientRects) {
    range.getClientRects = () => [] as unknown as DOMRectList;
    range.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
  const globals = globalThis as { ClipboardEvent?: unknown };
  globals.ClipboardEvent ??= class ClipboardEvent extends window.Event {
    clipboardData: unknown;
    constructor(type: string, init: { clipboardData?: unknown } = {}) {
      super(type, init as EventInit);
      this.clipboardData = init.clipboardData ?? null;
    }
  };
}
