import { parseRun as parseDocsRun } from "./docs/parse";
import { parseRun as parseMarkdownRun } from "./markdown/parse";
import { parseRun as parseTxtRun } from "./txt/parse";
import type { ParseRun, ProfileId } from "./types";

export interface ProfileParser {
  /** True when `run` gives a check at open for a file that it parses. */
  readonly checks: boolean;
  run(bytes: Uint8Array): ParseRun;
}

/** The parse step of each profile, with no editor schema. The parse worker loads this module. */
export const parsers: Partial<Record<ProfileId, ProfileParser>> = {
  md: { checks: true, run: parseMarkdownRun },
  txt: { checks: true, run: parseTxtRun },
  docs: { checks: true, run: parseDocsRun },
};
