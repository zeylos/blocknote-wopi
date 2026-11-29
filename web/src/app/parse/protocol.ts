import type { CheckResult, ParseResult, ProfileId } from "../../profiles";

export interface ParseRequest {
  profileId: ProfileId;
  bytes: Uint8Array;
  /** The worker also runs the check of the profile, after the parse. */
  check?: boolean;
}

/** The first answer. */
export type ParseResponse = ParseResult;

/** The second answer. It follows the first one only when the request asked for the check and the parse worked. */
export interface CheckResponse {
  check: CheckResult;
}

export type WorkerMessage = ParseResponse | CheckResponse;

export const isCheckResponse = (message: WorkerMessage): message is CheckResponse => "check" in message;
