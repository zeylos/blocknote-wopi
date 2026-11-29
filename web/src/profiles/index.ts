import { docsProfile } from "./docs";
import { markdownProfile } from "./markdown";
import { txtProfile } from "./txt";
import type { Profile, ProfileId } from "./types";

export type {
  AnyBlockNoteSchema,
  BlockLabel,
  ChangeKind,
  CheckItem,
  CheckResult,
  ParseError,
  ParseErrorCode,
  ParseResult,
  Profile,
  ProfileBlock,
  ProfileExtras,
  ProfileFeatures,
  ProfileLimits,
  ProfileId,
  ProfileMeta,
} from "./types";

export { CHANGE_KINDS, validCheckResult } from "./check-result";

export const profiles: readonly Profile[] = [markdownProfile, txtProfile, docsProfile];

export function profileById(id: string): Profile | undefined {
  return profiles.find((profile) => profile.id === (id as ProfileId));
}

export function profileForFileName(name: string): Profile | undefined {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  const extension = name.slice(dot).toLowerCase();
  return profiles.find((profile) => profile.extensions.includes(extension));
}
