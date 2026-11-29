/**
 * Why an import stops. `too-large`: a size is above its bound. `too-complex`: a count is above a bound of the file or of the
 * docs profile. `too-deep`: a nesting is too deep. `too-slow`: the conversion needs more time than it has. `not-a-docx`: the bytes are
 * not a Word file. `unsafe`: the file holds an entry that the import never reads. `failed`: the converter cannot read the file.
 */
export type ImportRefusedReason = "too-large" | "too-complex" | "too-deep" | "too-slow" | "not-a-docx" | "unsafe" | "failed";

export class ImportRefused extends Error {
  override readonly name = "ImportRefused";
  constructor(
    readonly reason: ImportRefusedReason,
    /** The limit that the file breaks, as an English sentence or phrase. Absent when no limit applies. */
    readonly limit?: string,
  ) {
    super(limit ? `Import refused (${reason}): ${limit}` : `Import refused (${reason})`);
  }
}
