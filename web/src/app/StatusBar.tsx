import { useCallback, useEffect, useRef, useState } from "react";
import type { Config, Session, ShellSnapshot } from "./session";
import { describeChange, type Translate } from "./i18n";
import { saveRefusalKey } from "./saveRefusal";
import { reasonNotice, saveBlocked, type ReasonNotice } from "./saveReason";
import type { CheckResult } from "../profiles";
import { FileMenu } from "./FileMenu";
import { ModeToggle, TocToggle } from "./barControls";
import { AlertIcon, CheckIcon, ClockIcon, CloseIcon, ErrorIcon, InfoIcon, LockIcon, PlugIcon, SpinnerIcon } from "./icons";
import { fileNoticeLevel, noticeLevel, type NoticeLevel } from "./noticeLevel";
import { UserCircles } from "./userCircles";
import type { FileNotice, FileTarget } from "./file/transfer";

export type ConnectionLabel = "connecting" | "read-only" | "saving" | "saved" | "waiting" | "not-saved" | "offline" | "closed";

/** The plain-word state of the connection and of the save. The relay client reports `unsaved` and `unacked` for each writer. */
export function connectionLabel(snap: ShellSnapshot): ConnectionLabel {
  const { status } = snap;
  if (snap.localRefusal !== null) return "read-only";
  switch (status.state) {
    case "closed":
      return "closed";
    case "reconnecting":
      return snap.ready ? "offline" : "connecting";
    case "synced":
      if (snap.refusal !== null || snap.check.locked || !status.canWrite) return "read-only";
      if (status.pushStopped || status.pushUnreachable || snap.saveRefused !== null || saveBlocked(snap.conflict)) return "not-saved";
      if (status.pushBlocked) return "waiting";
      return status.unacked > 0 || status.unsaved ? "saving" : "saved";
    case "solo":
      return "read-only";
    case "connecting":
      return snap.ready ? "offline" : "connecting";
    default:
      return "connecting";
  }
}

const LABEL_TEXT = {
  connecting: "statusConnecting",
  "read-only": "statusReadOnly",
  saving: "statusSaving",
  saved: "statusSaved",
  waiting: "statusWaiting",
  "not-saved": "statusNotSaved",
  offline: "statusOffline",
  closed: "statusClosed",
} as const;

const LABEL_ICON = {
  connecting: SpinnerIcon,
  "read-only": LockIcon,
  saving: SpinnerIcon,
  saved: CheckIcon,
  waiting: ClockIcon,
  "not-saved": AlertIcon,
  offline: PlugIcon,
  closed: PlugIcon,
} as const;

const LEVEL_ICON: Record<NoticeLevel, typeof InfoIcon> = { info: InfoIcon, caution: AlertIcon, error: ErrorIcon };

const PASTE_KEYS = { plain: "pastePlain", refused: "pasteRefused", unreadable: "pasteUnreadable", selection: "pasteSelection" } as const;

function Notice({ kind, reason, level = noticeLevel(kind), children }: { kind: string; reason?: string; level?: NoticeLevel; children: React.ReactNode }) {
  const LevelIcon = LEVEL_ICON[level];
  return (
    <div className={`notice notice-${kind} notice-level-${level}`} role="alert" data-testid={`notice-${kind}`} data-reason={reason || undefined}>
      <LevelIcon className="notice-icon" />
      {children}
    </div>
  );
}

function CloseButton({ onClick, testId, t }: { onClick: () => void; testId: string; t: Translate }) {
  return (
    <button type="button" className="notice-close" title={t("close")} onClick={onClick} data-testid={testId}>
      <CloseIcon />
      <span className="visually-hidden">{t("close")}</span>
    </button>
  );
}

// The label changes at each push. The live region keeps one text for these labels, so a screen reader stays quiet.
const ROUTINE: readonly ConnectionLabel[] = ["saving", "saved"];
const announcedKey = (label: ConnectionLabel) => (ROUTINE.includes(label) ? "statusConnected" : LABEL_TEXT[label]);

function CopyVersion({ getText, t }: { getText: () => string | null; t: Translate }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (state !== "manual") return;
    area.current?.focus();
    area.current?.select();
  }, [state]);
  const copy = async () => {
    const value = getText() ?? "";
    setText(value);
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  return (
    <>
      <button type="button" className="bw-button" onClick={() => void copy()} data-testid="copy-version">
        {t("copyVersion")}
      </button>
      {state === "copied" && <span data-testid="copied">{t("copied")}</span>}
      {state === "manual" && (
        <span className="copy-manual">
          <span>{t("copyManual")}</span>
          <textarea
            readOnly
            rows={8}
            value={text}
            aria-label={t("versionLabel")}
            data-testid="copy-text"
            ref={area}
          />
        </span>
      )}
    </>
  );
}

function ReloadButton({ t }: { t: Translate }) {
  return (
    <button type="button" className="bw-button bw-button-primary" onClick={() => location.reload()} data-testid="reload-button">
      {t("reloadButton")}
    </button>
  );
}

const FATAL_BY_STATUS: Partial<Record<number, "seedForbidden" | "seedNotFound" | "seedUnsupported">> = { 403: "seedForbidden", 404: "seedNotFound", 415: "seedUnsupported" };
const fatalKey = (seedStatus: number | null) => (seedStatus === null ? "fatal" : (FATAL_BY_STATUS[seedStatus] ?? "fatal"));

function ConflictNotice({ session, canWrite, notice, reason, t }: { session: Session; canWrite: boolean; notice: ReasonNotice; reason?: string; t: Translate }) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const choose = async (overwrite: boolean) => {
    setBusy(true);
    setFailed(!(await session.resolveConflict(overwrite)));
    setBusy(false);
  };
  if (!canWrite) return <Notice kind="conflict" reason={reason}>
        <span>{t(notice.readOnlyKey)}</span>
      </Notice>;
  return (
    <Notice kind="conflict" reason={reason}>
      <span>{t(notice.key)}</span>
      <button type="button" className="bw-button" disabled={busy} onClick={() => void choose(true)} data-testid="conflict-keep">
        {t("conflictKeep")}
      </button>
      <button type="button" className="bw-button" disabled={busy} onClick={() => void choose(false)} data-testid="conflict-reload">
        {t("conflictReload")}
      </button>
      {failed && <span>{t("resolveFailed")}</span>}
    </Notice>
  );
}

function ChangeList({ check, t }: { check: Exclude<CheckResult, { class: "none" | "unchecked" }>; t: Translate }) {
  const more = check.total - check.items.length;
  return (
    <ul className="check-items" data-testid="check-items">
      {check.items.map((item, index) => (
        <li key={index} data-testid="check-item">
          {describeChange(t, item)}
        </li>
      ))}
      {more > 0 && <li data-testid="check-more">{t("checkMore", { count: String(more) })}</li>}
    </ul>
  );
}

function CheckNotices({ session, snap, canWrite, userId, t }: { session: Session; snap: ShellSnapshot; canWrite: boolean; userId: string; t: Translate }) {
  const { result, accepted, locked, noticeClosed } = snap.check;
  if (result === null || result.class === "none") return null;
  const listed = result.class === "unchecked" ? null : result;
  if (locked) {
    return (
      <Notice kind="check-readonly">
        <span>{t(listed ? "checkRisky" : "checkUnchecked")}</span>
        {listed && <ChangeList check={listed} t={t} />}
        {canWrite ? (
          <>
            <span>{t(listed ? "checkEditMeans" : "checkEditMeansUnknown")}</span>
            <button type="button" className="bw-button bw-button-primary" onClick={() => session.acceptChanges()} data-testid="check-accept">
              {t("checkAccept")}
            </button>
          </>
        ) : (
          <span>{t("checkReaderHint")}</span>
        )}
      </Notice>
    );
  }
  if (noticeClosed) return null;
  const close = <CloseButton onClick={() => session.dismissCheckNotice()} testId="check-close" t={t} />;
  if (result.class === "mild") {
    return (
      <Notice kind="check-mild">
        <span>{t("checkMild")}</span>
        {listed && <ChangeList check={listed} t={t} />}
        {close}
      </Notice>
    );
  }
  if (accepted !== null && accepted.id !== userId) {
    return (
      <Notice kind="check-accepted">
        <span>{t(listed ? "checkAccepted" : "checkAcceptedUnknown", { name: accepted.name })}</span>
        {close}
      </Notice>
    );
  }
  return null;
}

interface Props {
  config: Config;
  session: Session;
  snap: ShellSnapshot;
  t: Translate;
  /** The open document, for the "File" menu. The menu is absent when the page has no editor. */
  file?: FileTarget | null;
  /** True when the bar shows the file name, that is when the large title is out of view. */
  titleShown?: boolean;
  /** The local reading view. Absent when the user cannot edit, so the bar has no toggle. */
  reading?: { value: boolean; onChange: (reading: boolean) => void };
  /** The side panel of the table of contents. Absent for a text file and when the page has no editor. */
  toc?: { open: boolean; onChange: (open: boolean) => void };
}

type SnapStatus = ShellSnapshot["status"];

function FileNoticeView({ notice, onClose, t }: { notice: FileNotice | null; onClose: () => void; t: Translate }) {
  if (notice === null) return null;
  return (
    <Notice kind="file" reason={notice.reason} level={fileNoticeLevel(notice)}>
      <span>{notice.message}</span>
      {notice.details.length > 0 && (
        <ul className="check-items" data-testid="file-notice-items">
          {notice.details.map((detail, index) => (
            <li key={index}>{detail}</li>
          ))}
        </ul>
      )}
      <CloseButton onClick={onClose} testId="file-close" t={t} />
    </Notice>
  );
}

function ActionNotices({ action, status, snap, session, t }: { action: string | undefined; status: SnapStatus; snap: ShellSnapshot; session: Session; t: Translate }) {
  return (
    <>
      {action === "reload-page" && (
        <Notice kind="reload-page">
          <span>{t("reloadPage")}</span>
          <ReloadButton t={t} />
        </Notice>
      )}
      {action === "document-damaged" && (
        <Notice kind="document-damaged">
          <span>{t("documentDamaged")}</span>
          <ReloadButton t={t} />
        </Notice>
      )}
      {action === "update-too-large" && (
        <Notice kind="update-too-large">
          <span>{t("updateTooLarge")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
          <ReloadButton t={t} />
        </Notice>
      )}
      {action === "reopen-from-host" && status.pushStopped !== "reopen-from-host" && (
        <Notice kind="reopen-from-host">
          <span>{t("reopenFromHost")}</span>
        </Notice>
      )}
      {action === "fatal" && (
        <Notice kind="fatal">
          <span>{t(fatalKey(snap.seedStatus))}</span>
          <details>
            <summary>{t("details")}</summary>
            <span lang="en">{status.reason?.message}</span>
          </details>
        </Notice>
      )}
    </>
  );
}

function DismissibleNotices({ snap, session, t }: { snap: ShellSnapshot; session: Session; t: Translate }) {
  return (
    <>
      {snap.mediaDropped && (
        <Notice kind="media-dropped">
          <span>{t("mediaDropped")}</span>
          <CloseButton onClick={() => session.dismissMediaNotice()} testId="media-close" t={t} />
        </Notice>
      )}
      {snap.pasteNotice !== null && (
        <Notice kind={`paste-${snap.pasteNotice}`}>
          <span>{t(PASTE_KEYS[snap.pasteNotice])}</span>
          <CloseButton onClick={() => session.dismissPasteNotice()} testId="paste-close" t={t} />
        </Notice>
      )}
      {snap.imageNotice !== null && (
        <Notice kind={`image-${snap.imageNotice}`}>
          <span>{t(`imageNotice.${snap.imageNotice}`, { name: snap.imageNoticeDetail ?? "" })}</span>
          <CloseButton onClick={() => session.dismissImageNotice()} testId="image-close" t={t} />
        </Notice>
      )}
      {snap.discarded.map((version) => (
        <Notice kind="discarded" key={version.id}>
          <span>{t("discarded")}</span>
          {version.text !== null && <CopyVersion getText={() => version.text} t={t} />}
          <CloseButton onClick={() => session.dismissDiscarded(version.id)} testId="discarded-close" t={t} />
        </Notice>
      ))}
    </>
  );
}

function PushNotices({ config, status, snap, session, t }: { config: Config; status: SnapStatus; snap: ShellSnapshot; session: Session; t: Translate }) {
  return (
    <>
      {status.pushStopped === "reopen-from-host" && (
        <Notice kind="push-reopen">
          <span>{t("pushReopen")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
        </Notice>
      )}
      {status.pushStopped === "file-too-large" && (
        <Notice kind="file-too-large">
          <span>{t(config.editor === "docs" ? "fileTooLargeDocs" : "fileTooLarge")}</span>
        </Notice>
      )}
      {status.pushStopped === "invalid-document" && (
        <Notice kind="push-invalid">
          <span>{t("pushInvalid")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
          <ReloadButton t={t} />
        </Notice>
      )}
      {status.pushStopped === "editor-mismatch" && (
        <Notice kind="editor-mismatch">
          <span>{t("editorMismatch")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
        </Notice>
      )}
      {status.pushStopped === "no-write-session" && (
        <Notice kind="push-no-write">
          <span>{t("pushNoWrite")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
        </Notice>
      )}
      {status.pushUnreachable && !status.pushStopped && (
        <Notice kind="push-unreachable">
          <span>{t("pushUnreachable")}</span>
          <CopyVersion getText={() => session.currentText()} t={t} />
        </Notice>
      )}
      {snap.saveRefused !== null && (
        <Notice kind="save-refused">
          <span>{t(saveRefusalKey(snap.saveRefused))}</span>
        </Notice>
      )}
      {status.pushBlocked && !status.pushStopped && (
        <Notice kind="push-blocked">
          <span>{t("pushBlocked")}</span>
        </Notice>
      )}
      {snap.tokenExpiring && (
        <Notice kind="token-expiring">
          <span>{t("tokenExpiring")}</span>
        </Notice>
      )}
      {snap.reloadRequired && (
        <Notice kind="reload-required">
          <span>{t("reloadRequired")}</span>
        </Notice>
      )}
    </>
  );
}

function ReasonNotices({ notice, closed, status, snap, session, t }: { notice: ReasonNotice | null; closed: boolean; status: SnapStatus; snap: ShellSnapshot; session: Session; t: Translate }) {
  return (
    <>
      {notice && !closed && notice.kind === "conflict" && <ConflictNotice session={session} canWrite={status.canWrite} notice={notice} reason={snap.conflict.reason} t={t} />}
      {notice && !closed && notice.kind === "save-stalled" && (
        <Notice kind="save-stalled" reason={snap.conflict.reason}>
          <span>{t(notice.key)}</span>
          {notice.copy && status.canWrite && <CopyVersion getText={() => session.currentText()} t={t} />}
        </Notice>
      )}
      {snap.seedFailed && !closed && (
        <Notice kind="seed-failed">
          <span>{t("seedFailed")}</span>
        </Notice>
      )}
    </>
  );
}

function BarLeft({ label, t }: { label: ConnectionLabel; t: Translate }) {
  const LabelIcon = LABEL_ICON[label];
  const labelText = t(LABEL_TEXT[label]);
  return (
    <div className="bar-left">
      <span className={`connection connection-${label}`} data-testid="connection" data-state={label} title={labelText}>
        <LabelIcon className="connection-icon" />
        <span className="connection-text">{labelText}</span>
      </span>
      <span className="visually-hidden" role="status" aria-live="polite" data-testid="live-status">
        {t(announcedKey(label))}
      </span>
    </div>
  );
}

export function StatusBar({ config, session, snap, t, file, titleShown = true, reading, toc }: Props) {
  const [fileNotice, setFileNotice] = useState<FileNotice | null>(null);
  const [fileJobs, setFileJobs] = useState(0);
  const fileBusy = fileJobs > 0;
  const onBusyChange = useCallback((busy: boolean) => setFileJobs((count) => Math.max(0, count + (busy ? 1 : -1))), []);
  const label = connectionLabel(snap);
  const { status } = snap;
  const closed = status.state === "closed";
  const notice = reasonNotice(snap.conflict);
  const action = closed ? status.reason?.action : undefined;
  return (
    <header className="shell-header">
      <div className="status-bar">
        <BarLeft label={label} t={t} />
        <div className="bar-title" data-shown={titleShown} aria-hidden={!titleShown} data-testid="bar-file-name">
          <span>{config.fileName}</span>
        </div>
        <div className="bar-right">
          <UserCircles users={snap.users} t={t} />
          {reading && <ModeToggle reading={reading.value} onChange={reading.onChange} disabled={fileBusy} t={t} />}
          {toc && <TocToggle open={toc.open} onChange={toc.onChange} t={t} />}
          {file && <FileMenu target={file} t={t} onNotice={setFileNotice} onBusyChange={onBusyChange} />}
        </div>
      </div>
      <FileNoticeView notice={fileNotice} onClose={() => setFileNotice(null)} t={t} />
      <ActionNotices action={action} status={status} snap={snap} session={session} t={t} />
      {snap.ready && snap.refusal === null && !closed && <CheckNotices session={session} snap={snap} canWrite={status.canWrite} userId={config.userId} t={t} />}
      <DismissibleNotices snap={snap} session={session} t={t} />
      <PushNotices config={config} status={status} snap={snap} session={session} t={t} />
      <ReasonNotices notice={notice} closed={closed} status={status} snap={snap} session={session} t={t} />
    </header>
  );
}
