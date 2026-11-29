import type { BlockNoteEditor } from "@blocknote/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { activeIndex, type TocHeading } from "./tocHeadings";

const HEADING = '.bn-block-content[data-content-type="heading"]';
// The distance of the line from the top of the view: the scroll margin of a heading (16px) plus a slack of 8px.
const LINE_PX = 24;
const END_PX = 2;
// The scroll margin of a heading in `sidePanel.css`: where a click on an entry puts the heading.
const MARGIN_PX = 16;
const RANGE_SLACK_PX = 8;
// A smooth scroll sends scroll events at each frame, so a longer quiet time means that the scroll has ended.
const SETTLE_MS = 150;

export const hasBox = (element: Element): boolean => element.getClientRects().length > 0;

export function headingElements(editor: BlockNoteEditor): Map<string, HTMLElement> {
  const found = new Map<string, HTMLElement>();
  const root = editor.domElement;
  if (!root) return found;
  for (const element of root.querySelectorAll<HTMLElement>(HEADING)) {
    const id = element.closest<HTMLElement>("[data-id]")?.dataset["id"];
    if (id !== undefined) found.set(id, element);
  }
  return found;
}

interface Measure {
  ids: string[];
  tops: number[];
  elements: HTMLElement[];
  index: Map<string, number>;
}

/** One batch: the lookup of the elements, then all reads. A heading with no layout box (in a closed toggle) is left out. */
function measure(editor: BlockNoteEditor, scroller: HTMLElement, headings: readonly TocHeading[]): Measure {
  const found = headingElements(editor);
  const base = scroller.getBoundingClientRect().top - scroller.scrollTop;
  const out: Measure = { ids: [], tops: [], elements: [], index: new Map() };
  for (const heading of headings) {
    const element = found.get(heading.id);
    if (!element || !hasBox(element)) continue;
    out.index.set(heading.id, out.ids.length);
    out.ids.push(heading.id);
    out.elements.push(element);
    out.tops.push(element.getBoundingClientRect().top - base);
  }
  return out;
}

interface ActiveHeading {
  activeId: string | null;
  remeasure: () => void;
  /** The chosen entry stays active until the scroll to it ends and the user scrolls again. */
  choose: (id: string) => void;
}

/** The id of the active heading. A scroll costs one binary search. A layout change measures the positions again. */
export function useActiveHeading(editor: BlockNoteEditor, headings: readonly TocHeading[]): ActiveHeading {
  const [activeId, setActiveId] = useState<string | null>(null);
  const latest = useRef(headings);
  latest.current = headings;
  const control = useRef<{ remeasure: () => void; choose: (id: string) => void } | null>(null);

  useEffect(() => {
    const scroller = editor.domElement?.closest<HTMLElement>(".shell-body") ?? null;
    if (!scroller) return;
    let measured: Measure | null = null;
    let chosen: string | null = null;
    let range: [number, number] = [0, 0];
    let settled = true;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;

    const update = () => {
      frame = 0;
      const view = () => ({
        scrollTop: scroller.scrollTop,
        height: scroller.clientHeight,
        line: LINE_PX,
        atEnd: scroller.scrollTop > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= END_PX,
      });
      measured ??= measure(editor, scroller, latest.current);
      let index = activeIndex(measured.tops, view());
      // A re-created element can leave a stale position, so the two elements that the result depends on must still be in the page.
      if (index >= 0 && (!measured.elements[index]!.isConnected || measured.elements[index + 1]?.isConnected === false)) {
        measured = measure(editor, scroller, latest.current);
        index = activeIndex(measured.tops, view());
      }
      let id = index < 0 ? null : measured.ids[index]!;
      if (chosen !== null && measured.index.has(chosen)) id = chosen;
      setActiveId((old) => (old === id ? old : id));
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(update);
    };
    const remeasure = () => {
      measured = null;
      schedule();
    };
    const settle = () => {
      settled = false;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => (settled = true), SETTLE_MS);
    };
    const onScroll = () => {
      // A scroll to the chosen heading stays in the range between its start and its end. A jump out of it, or a scroll after it, is the user.
      if (chosen !== null) {
        const top = scroller.scrollTop;
        if (settled || top < range[0] || top > range[1]) chosen = null;
        else settle();
      }
      schedule();
    };
    const forget = () => {
      chosen = null;
      schedule();
    };

    control.current = {
      remeasure,
      choose: (id) => {
        measured ??= measure(editor, scroller, latest.current);
        const at = measured.index.get(id);
        const start = scroller.scrollTop;
        const end = at === undefined ? start : Math.min(Math.max(measured.tops[at]! - MARGIN_PX, 0), scroller.scrollHeight - scroller.clientHeight);
        range = [Math.min(start, end) - RANGE_SLACK_PX, Math.max(start, end) + RANGE_SLACK_PX];
        chosen = id;
        settle();
        schedule();
      },
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", forget, { passive: true });
    scroller.addEventListener("touchmove", forget, { passive: true });
    scroller.addEventListener("keydown", forget);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(remeasure);
    resize?.observe(scroller);
    if (editor.domElement) resize?.observe(editor.domElement);
    remeasure();
    return () => {
      control.current = null;
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", forget);
      scroller.removeEventListener("touchmove", forget);
      scroller.removeEventListener("keydown", forget);
      resize?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(settleTimer);
    };
  }, [editor]);

  useEffect(() => {
    control.current?.remeasure();
  }, [headings]);

  const remeasure = useCallback(() => control.current?.remeasure(), []);
  const choose = useCallback((id: string) => control.current?.choose(id), []);
  return { activeId: activeId ?? headings[0]?.id ?? null, remeasure, choose };
}
