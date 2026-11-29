// Each colour has a contrast ratio of 4.5 or more with the white text of the cursor label.
const PALETTE = ["#d93025", "#c2410c", "#b06000", "#188038", "#087f7a", "#1a73e8", "#5f4bd8", "#a142f4", "#c2185b", "#6d4c41", "#455a64", "#7b1fa2"];

/** A stable colour for a user id. The same id gives the same colour on every client. */
export function userColour(userId: string): string {
  let hash = 2166136261;
  for (let i = 0; i < userId.length; i++) {
    hash ^= userId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return PALETTE[(hash >>> 0) % PALETTE.length]!;
}
