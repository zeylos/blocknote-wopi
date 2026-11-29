import type { BlockNoteEditor } from "@blocknote/core";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { Translate } from "./i18n";
import { entryLabel, extractHeadings, sameHeadings, TOC_MAX_ENTRIES, type TocHeading } from "./tocHeadings";
import { hasBox, headingElements, useActiveHeading } from "./useActiveHeading";

const UPDATE_DELAY_MS = 150;
// The refresh must not wait longer than this when a collaborator types without a pause.
const UPDATE_MAX_WAIT_MS = 1000;

interface HeadingList {
  headings: TocHeading[];
  cut: boolean;
}

function readHeadings(editor: BlockNoteEditor): HeadingList {
  const all = extractHeadings(editor.document);
  return all.length > TOC_MAX_ENTRIES ? { headings: all.slice(0, TOC_MAX_ENTRIES), cut: true } : { headings: all, cut: false };
}

/** The headings of the document, read again after each change, also a change of another user. `onRefresh` runs after each read. */
function useHeadings(editor: BlockNoteEditor, onRefresh: () => void): HeadingList {
  const [list, setList] = useState(() => readHeadings(editor));
  const refreshed = useRef(onRefresh);
  refreshed.current = onRefresh;
  useEffect(() => {
    let trailing: ReturnType<typeof setTimeout> | undefined;
    let longest: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      setList((old) => {
        const next = readHeadings(editor);
        return old.cut === next.cut && sameHeadings(old.headings, next.headings) ? old : next;
      });
      refreshed.current();
    };
    const flush = () => {
      clearTimeout(trailing);
      clearTimeout(longest);
      longest = undefined;
      refresh();
    };
    refresh();
    const stop = editor.onChange(() => {
      clearTimeout(trailing);
      trailing = setTimeout(flush, UPDATE_DELAY_MS);
      longest ??= setTimeout(flush, UPDATE_MAX_WAIT_MS);
    });
    return () => {
      clearTimeout(trailing);
      clearTimeout(longest);
      stop();
    };
  }, [editor]);
  return list;
}

/** A heading in a closed toggle has no box, so the view scrolls to the nearest ancestor with a box. */
function scrollToHeading(editor: BlockNoteEditor, id: string): void {
  let target: Element | null = headingElements(editor).get(id) ?? null;
  while (target && !hasBox(target)) target = target.parentElement;
  if (!target) return;
  // The grid of a toggle starts above the text of the toggle block, so the view goes to that text.
  if (target.matches(".bn-toggle-frame")) target = target.querySelector(":scope > .bn-toggle-slot > .bn-block-content") ?? target;
  const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  target.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
}

const Entry = memo(function Entry({ heading, active, onGo }: { heading: TocHeading; active: boolean; onGo: (id: string) => void }) {
  return (
    <li>
      <button
        type="button"
        className="toc-entry"
        data-testid="toc-entry"
        data-level={heading.level}
        data-block-id={heading.id}
        title={heading.text}
        aria-current={active ? "location" : undefined}
        // The editor keeps its focus and its selection when the user clicks an entry.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onGo(heading.id)}
      >
        <span className="toc-text">{entryLabel(heading.text)}</span>
      </button>
    </li>
  );
});

export function TableOfContents({ editor, t, onNavigate }: { editor: BlockNoteEditor; t: Translate; onNavigate?: () => void }) {
  const remeasure = useRef(() => {});
  const { headings, cut } = useHeadings(editor, () => remeasure.current());
  const active = useActiveHeading(editor, headings);
  remeasure.current = active.remeasure;
  const activeId = active.activeId;
  const { choose } = active;
  const list = useRef<HTMLUListElement>(null);
  const navigate = useRef(onNavigate);
  navigate.current = onNavigate;

  const go = useCallback(
    (id: string) => {
      choose(id);
      scrollToHeading(editor, id);
      navigate.current?.();
    },
    [editor, choose],
  );

  useEffect(() => {
    const current = list.current?.querySelector<HTMLElement>('[aria-current="location"]');
    const body = list.current?.closest<HTMLElement>(".side-panel-body");
    if (!current || !body) return;
    const box = body.getBoundingClientRect();
    const rect = current.getBoundingClientRect();
    if (rect.top < box.top) body.scrollTop -= box.top - rect.top + 8;
    else if (rect.bottom > box.bottom) body.scrollTop += rect.bottom - box.bottom + 8;
  }, [activeId]);

  if (headings.length === 0)
    return (
      <p className="toc-empty" data-testid="toc-empty">
        {t("tocEmpty")}
      </p>
    );
  return (
    <nav aria-label={t("tocLabel")} data-testid="toc">
      <ul className="toc-list" ref={list}>
        {headings.map((heading) => (
          <Entry key={heading.id} heading={heading} active={heading.id === activeId} onGo={go} />
        ))}
      </ul>
      {cut && (
        <p className="toc-empty" data-testid="toc-cut">
          {t("tocCut", { count: String(TOC_MAX_ENTRIES) })}
        </p>
      )}
    </nav>
  );
}
