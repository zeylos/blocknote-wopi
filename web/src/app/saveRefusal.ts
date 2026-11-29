import type { TextKey } from "./i18n";

/** The key of the notice for a file that the page does not push. The detail of `too-complex` tells which limit the file broke. */
export function saveRefusalKey(refusal: { code: string; message: string }): TextKey {
  if (refusal.code === "too-large") return "saveRefusedSize";
  if (refusal.code === "too-deep") return "saveRefusedDeep";
  if (refusal.code !== "too-complex") return "saveRefusedUnknown";
  if (refusal.message.startsWith("A table")) return "saveRefusedTable";
  if (refusal.message.startsWith("A paragraph") || refusal.message.startsWith("The links")) return "saveRefusedInline";
  if (refusal.message.startsWith("The document has")) return "saveRefusedBlocks";
  if (refusal.message.startsWith("The file has more than")) return "saveRefusedLines";
  return "saveRefusedUnknown";
}
