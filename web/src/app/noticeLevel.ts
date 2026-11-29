export type NoticeLevel = "info" | "caution" | "error";

const ERROR = new Set(["fatal", "document-damaged", "update-too-large", "push-invalid", "push-reopen", "push-no-write", "editor-mismatch", "file-too-large", "save-refused", "reopen-from-host", "reload-page", "discarded"]);
const INFO = new Set(["check-mild", "check-accepted", "paste-plain"]);

/** The level of a notice by its kind. An unknown kind gets the caution level. */
export function noticeLevel(kind: string): NoticeLevel {
  if (ERROR.has(kind)) return "error";
  if (INFO.has(kind)) return "info";
  return "caution";
}

/** The level of the notice after an export or an import. A reason marks a refusal or a failure. Details mark a success with losses. */
export function fileNoticeLevel(notice: { reason?: string; details: readonly string[] }): NoticeLevel {
  if (notice.reason !== undefined) return "error";
  return notice.details.length > 0 ? "caution" : "info";
}
