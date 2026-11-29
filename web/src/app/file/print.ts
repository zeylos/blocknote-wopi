const POLL_MS = 100;
const QUIET_POLLS = 3;

/** True when no formula and no diagram waits for its drawing and each image has its data. */
export function drawn(root: ParentNode): boolean {
  if (root.querySelector(".bn-guard-lazy")) return false;
  for (const image of root.querySelectorAll("img")) if (!image.complete) return false;
  return true;
}

/** Waits until the page stays drawn for a few polls, or until `limitMs` passes. It gives true for a page that is drawn. */
export async function settled(root: ParentNode, limitMs: number): Promise<boolean> {
  const end = Date.now() + limitMs;
  let quiet = 0;
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    quiet = drawn(root) ? quiet + 1 : 0;
    if (quiet >= QUIET_POLLS) return true;
  }
  return false;
}

/**
 * Prints the page. The `docs` profile draws each formula and each diagram first (the guards and the breaker stay in force), so what
 * the page cannot draw prints as its source. The draw of everything ends after the print.
 */
export async function printPage(options: { draw: boolean; root: ParentNode; limitMs?: number }): Promise<void> {
  const near = options.draw ? await import("../../profiles/docs/near") : null;
  const breaker = near ? (await import("../../profiles/docs/drawMarks")).drawBreaker() : null;
  near?.setDrawAll(true);
  try {
    if (near) await settled(options.root, options.limitMs ?? 15_000);
    // The dialog blocks the thread until the user closes it. The breaker must not read that wait as the stall of a draw.
    const before = performance.now();
    try {
      window.print();
    } finally {
      breaker?.ignoreGap(before);
    }
  } finally {
    near?.setDrawAll(false);
  }
}
