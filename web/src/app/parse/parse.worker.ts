import { parsers } from "../../profiles/parsers";
import type { CheckResult } from "../../profiles";
import type { ParseRequest, WorkerMessage } from "./protocol";

interface WorkerScope {
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
  postMessage(message: WorkerMessage): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { profileId, bytes, check } = event.data;
  const parser = parsers[profileId];
  if (!parser) {
    scope.postMessage({ ok: false, error: { code: "internal", message: `No parser for the profile ${profileId}.` } });
    return;
  }
  const run = parser.run(bytes);
  // The page needs the parse at once: the check can end later, or never.
  scope.postMessage(run.result);
  if (!check || !run.result.ok || !run.check) return;
  let answer: CheckResult;
  try {
    answer = run.check();
  } catch {
    answer = { class: "unchecked", reason: "failed" };
  }
  scope.postMessage({ check: answer });
};
