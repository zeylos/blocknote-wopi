import { useEffect, useId, useRef, useState } from "react";
import type { Translate, TextKey } from "./i18n";
import type { FileNotice, FileTarget } from "./file/transfer";
import { DotsIcon } from "./icons";

type Action = "print" | "docx" | "markdown" | "import-markdown" | "import-docx";

interface Item {
  action: Action;
  label: TextKey;
}

const ITEMS: readonly Item[] = [
  { action: "print", label: "filePrint" },
  { action: "docx", label: "fileDocx" },
  { action: "markdown", label: "fileMarkdown" },
  { action: "import-markdown", label: "fileImportMarkdown" },
  { action: "import-docx", label: "fileImportDocx" },
];

/** What each profile offers. The `docs` profile has the exports and, for a writer, the imports. Any other profile can print. */
export function itemsFor(profileId: string, editable: boolean): readonly Item[] {
  if (profileId !== "docs") return ITEMS.filter((item) => item.action === "print");
  return ITEMS.filter((item) => editable || !item.action.startsWith("import"));
}

const MARKDOWN_ACCEPT = ".md,.markdown,.txt,text/markdown,text/plain";
const DOCX_ACCEPT = ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document";

interface Props {
  target: FileTarget;
  t: Translate;
  onNotice: (notice: FileNotice | null) => void;
  onBusyChange?: (busy: boolean) => void;
}

/** The three-dots control of the bar, named "File". The code of each action loads when the user picks it. */
export function FileMenu({ target, t, onNotice, onBusyChange }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const markdownInput = useRef<HTMLInputElement>(null);
  const docxInput = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const items = itemsFor(target.profile.id, target.editable);
  const live = useRef(target);
  live.current = target;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const work = async (job: () => Promise<FileNotice | null>) => {
    setBusy(true);
    onBusyChange?.(true);
    onNotice(null);
    try {
      const notice = await job();
      if (mounted.current) onNotice(notice);
    } catch (error) {
      console.error("file:", error);
      if (mounted.current) onNotice({ message: t("exportFailed"), details: [], reason: "failed" });
    } finally {
      // The parent keeps its own copy of the state, so it gets the end even after an unmount.
      onBusyChange?.(false);
      if (mounted.current) setBusy(false);
    }
  };

  const run = (action: Action) => {
    setOpen(false);
    button.current?.focus();
    const current = live.current;
    if (action === "import-markdown") return markdownInput.current?.click();
    if (action === "import-docx") return docxInput.current?.click();
    if (action === "print") {
      return void work(async () => {
        const { printPage } = await import("./file/print");
        await printPage({ draw: current.profile.id === "docs", root: current.editor.domElement ?? document });
        return null;
      });
    }
    void work(async () => (await import("./file/transfer")).exportFile(action, current, t));
  };

  const pick = (kind: "markdown" | "docx") => (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void work(async () => (await import("./file/transfer")).importFile(kind, file, live.current, t));
  };

  const move = (event: React.KeyboardEvent) => {
    const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      buttons[(at + step + buttons.length) % buttons.length]?.focus();
    }
  };

  return (
    <span className="file-menu" ref={root} onKeyDown={move}>
      <button
        type="button"
        ref={button}
        className="bar-button"
        title={t("fileMenu")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-busy={busy}
        data-testid="file-menu"
        onClick={() => setOpen((value) => !value)}
      >
        <DotsIcon />
        <span className="visually-hidden">{t("fileMenu")}</span>
      </button>
      {busy && (
        <span className="file-working" role="status" data-testid="file-working">
          {t("fileWorking")}
        </span>
      )}
      {open && (
        <div id={menuId} className="file-menu-list" role="menu" data-testid="file-menu-list">
          {items.map((item) => (
            <button key={item.action} type="button" role="menuitem" disabled={busy} data-testid={`file-${item.action}`} onClick={() => run(item.action)}>
              {t(item.label)}
            </button>
          ))}
        </div>
      )}
      {items.some((item) => item.action === "import-markdown") && (
        <>
          <input ref={markdownInput} type="file" hidden accept={MARKDOWN_ACCEPT} data-testid="file-input-markdown" onChange={pick("markdown")} />
          <input ref={docxInput} type="file" hidden accept={DOCX_ACCEPT} data-testid="file-input-docx" onChange={pick("docx")} />
        </>
      )}
    </span>
  );
}
