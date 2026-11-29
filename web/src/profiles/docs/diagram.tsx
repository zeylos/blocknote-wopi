import { plainContentToString } from "@blocknote/core";
import { PreviewPlaceholder, SourceBlockWithPreview, createReactBlockSpec, type ReactCustomBlockRenderProps } from "@blocknote/react";
import {
  createDiagramBlockConfig,
  getDiagramDictionary,
  parseDiagramCodeContent,
  parseDiagramCodeElement,
  trimDiagramSVG,
  withSVGFontFamily,
  type DiagramBlockConfig,
} from "@blocknote/diagram-block";
import DOMPurify from "dompurify";
import mermaid from "mermaid";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { guardLabelsOf } from "./dictionary";
import { NotStoredError, drawBreaker, drawTuning } from "./drawMarks";
import { diagramFault, withoutHandlers } from "./guards";
import { NodeBoundary, isDrawingAll, useNear } from "./near";
import "./guarded.css";

type Props = ReactCustomBlockRenderProps<DiagramBlockConfig>;

/** The time that the page waits for one render, for example for a code chunk on a slow network. A longer render ends in the notice for that diagram only, and its answer is dropped. It makes no trip. */
export const MAX_RENDER_MS = 10_000;
const SLOW = Symbol("slow");

// Mermaid has no call to stop a render, so the page draws one diagram at a time, and a diagram that left the page is never started.
let chain: Promise<unknown> = Promise.resolve();
// A pause before each render gives the browser a turn for the key presses that wait.
const PAUSE_MS = 30;
const enqueue = <T,>(job: () => Promise<T>): Promise<T> => {
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, PAUSE_MS));
  const run = chain.then(pause, pause).then(job);
  chain = run.catch(() => undefined);
  return run;
};

let counter = 0;

// Elements that load a file, run a script, or change an address are not in the allow list of the SVG profile or are forbidden here.
const FORBIDDEN_TAGS = ["foreignObject", "script", "image", "animate", "set", "animateMotion", "animateTransform", "iframe", "object", "embed", "audio", "video", "feImage"];

// Mermaid draws markers and fills with `url(#id)`. Any other `url()` can ask for a file.
const LOCAL_URL_ONLY = /^(?:(?!url\s*\().)*(?:url\(\s*["']?#[^)]*\)(?:(?!url\s*\().)*)*$/is;

// `image-set()` takes a bare string that names a file, with no `url()`.
// A browser reads a CSS escape in these attributes, so `\75rl(` would be `url(`.
const CSS_ATTRIBUTES = new Set(["style", "fill", "stroke", "filter", "mask", "clip-path", "marker-start", "marker-mid", "marker-end", "cursor"]);
const IMAGE_SET = /(?:-webkit-)?image-set\s*\(/i;

let purifierInstance: ReturnType<typeof DOMPurify> | undefined;

// The instance is made at the first use: a node test imports this file with no `window`.
const purifier = (): ReturnType<typeof DOMPurify> => {
  if (purifierInstance) return purifierInstance;
  const instance = DOMPurify(window);
  // The journey diagram puts its labels in a foreignObject. The label becomes one SVG text in the middle of the same box.
  instance.addHook("uponSanitizeElement", (node, data) => {
    if (data.tagName !== "foreignobject") return;
    const box = node as Element;
    const number = (name: string) => (Number.parseFloat(box.getAttribute(name) ?? "") || 0).toString();
    const text = box.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "text");
    text.setAttribute("x", (Number(number("x")) + Number(number("width")) / 2).toString());
    text.setAttribute("y", (Number(number("y")) + Number(number("height")) / 2).toString());
    text.setAttribute("text-anchor", "middle");
    text.setAttribute("dominant-baseline", "middle");
    text.textContent = (box.textContent ?? "").replace(/\s+/g, " ").trim();
    box.parentNode?.insertBefore(text, box);
  });
  instance.addHook("uponSanitizeAttribute", (_node, data) => {
    const name = data.attrName.toLowerCase();
    const value = data.attrValue;
    if ((name === "href" || name === "xlink:href") && !value.startsWith("#")) data.keepAttr = false;
    else if (CSS_ATTRIBUTES.has(name) && value.includes("\\")) data.keepAttr = false;
    else if (IMAGE_SET.test(value) || (/url\s*\(|@import|expression\s*\(/i.test(value) && !LOCAL_URL_ONLY.test(value))) data.keepAttr = false;
  });
  purifierInstance = instance;
  return instance;
};

const ROOT_PROPERTIES = new Set(["font-family", "font-size", "font-weight", "fill", "stroke", "color"]);

// Splits a text at a character outside of (), [], and {} nesting.
function splitTop(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
    else if (char === separator && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

const safeValue = (value: string): boolean => !/\\|@import|expression\s*\(/i.test(value) && !IMAGE_SET.test(value) && (!/url\s*\(/i.test(value) || LOCAL_URL_ONLY.test(value));

const keyframesSafe = (body: string): boolean =>
  !/\\|@|url\s*\(/i.test(body) &&
  Array.from(body.matchAll(/\{([^{}]*)\}/g)).every((block) =>
    splitTop(block[1]!, ";").every((declaration) => {
      const colon = declaration.indexOf(":");
      return colon < 0 || safeValue(declaration.slice(colon + 1));
    }),
  );

const declarationsOf = (body: string, only?: ReadonlySet<string>): string =>
  splitTop(body, ";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon < 1) return false;
      if (only && !only.has(declaration.slice(0, colon).trim().toLowerCase())) return false;
      return safeValue(declaration.slice(colon + 1));
    })
    .join(";");

/**
 * Keeps only the rules that start at the id of the SVG and go down into it. A sibling combinator or a pseudo class that looks outside is dropped.
 * The rules of the root itself keep a short list of properties, so a diagram cannot lay itself over the page.
 */
export function scopeCss(css: string, id: string): string {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf("{", at);
    if (open < 0) break;
    let depth = 1;
    let close = open + 1;
    for (; close < text.length && depth > 0; close++) depth += text[close] === "{" ? 1 : text[close] === "}" ? -1 : 0;
    const head = text.slice(at, open).trim();
    const body = text.slice(open + 1, close - 1);
    at = close;
    if (head.startsWith("@")) {
      if (/^@(?:-webkit-)?keyframes\s+[\w-]+$/i.test(head)) if (keyframesSafe(body)) out.push(`${head}{${body}}`);
      continue;
    }
    const selectors = splitTop(head, ",").map((selector) => selector.trim());
    const inside = selectors.every((selector) => selector.startsWith(`#${id}`) && !/[\w-]/.test(selector[id.length + 1] ?? "") && !/[+~\\@]|:has|:host|:root|:is|:where|:not/i.test(selector));
    if (!inside) continue;
    const root = selectors.some((selector) => selector === `#${id}`);
    const kept = declarationsOf(body, root ? ROOT_PROPERTIES : undefined);
    if (kept) out.push(`${head}{${kept}}`);
  }
  return out.join("\n");
}

/** Keeps only what the SVG profile of DOMPurify allows. An address is a fragment of the SVG, and a style rule stays inside the SVG. */
export function cleanSvg(svg: string): string {
  const body = purifier().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["style", "use"],
    FORBID_TAGS: FORBIDDEN_TAGS.flatMap((tag) => [tag, tag.toLowerCase()]),
    RETURN_DOM: true,
  });
  const root = body.firstElementChild;
  if (!root || root.localName !== "svg" || body.childElementCount !== 1) return "";
  const id = root.getAttribute("id") ?? "";
  for (const style of Array.from(root.querySelectorAll("style"))) {
    const scoped = /^[\w-]+$/.test(id) ? scopeCss(style.textContent ?? "", id) : "";
    if (scoped) style.textContent = scoped;
    else style.remove();
  }
  return new XMLSerializer().serializeToString(root);
}

interface Drawn {
  svg: string;
  /** The source that the picture shows. */
  of?: string;
  error?: string;
  /** The render did not end in time. */
  slow?: boolean;
}

const busy = (ms: number): void => {
  for (const end = performance.now() + ms; performance.now() < end; );
};

/** One guarded render: the hostile-text hook of the tests, the parse, the render with its time limit, and the clean SVG. It gives null when `stale` says that nobody waits. */
async function renderSvg(source: string, id: string, stale: () => boolean): Promise<string | null> {
  const tuning = drawTuning();
  if (tuning.spinMarker && source.includes(tuning.spinMarker)) busy(tuning.spinMs ?? 0);
  const text = withoutHandlers(source);
  await mermaid.parse(text);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(SLOW), MAX_RENDER_MS);
  });
  const { svg } = await Promise.race([mermaid.render(id, text), limit]).finally(() => clearTimeout(timer));
  if (stale()) return null;
  const clean = cleanSvg(svg);
  if (clean === "") throw new Error("The SVG is not valid.");
  return trimDiagramSVG(clean);
}

/** The time that the draws of one user action (an export) can use together. After it, the remaining diagrams give null. */
export interface DrawBudget {
  spentMs: number;
  limitMs: number;
}

const spent = (budget: DrawBudget | undefined): boolean => budget !== undefined && budget.spentMs >= budget.limitMs;

/**
 * Draws a diagram for an export and gives what `use` makes of its clean SVG. It follows the rules of the page: a source that a guard refuses, a hidden page, a page that holds
 * its draws (a trip, or no storage for the mark), a render that fails or is slow, or a spent `budget`, all give null. The draw joins the queue of the page.
 * `use` runs inside the measured draw, so the stall of the conversion counts and a slow conversion ends with the render time limit.
 */
export async function drawDiagramSvg<T>(source: string, fontFamily: string | undefined, use: (svg: string) => Promise<T | null>, budget?: DrawBudget): Promise<T | null> {
  const text = source.trim();
  if (text === "" || diagramFault(text) !== null || spent(budget)) return null;
  const breaker = drawBreaker();
  await breaker.inspected;
  if (breaker.isHidden()) return null;
  const id = `bn-diagram-${counter++}`;
  return enqueue(async () => {
    await breaker.idle();
    if (breaker.holds() || breaker.isHidden() || spent(budget)) return null;
    const start = performance.now();
    try {
      return await breaker.run(text, async () => {
        const svg = await renderSvg(text, id, () => false);
        if (svg === null) return null;
        return use(fontFamily ? withSVGFontFamily(svg, fontFamily) : svg);
      }, false, false);
    } catch {
      return null;
    } finally {
      if (budget) budget.spentMs += performance.now() - start;
    }
  });
}

/** Draws the source. An empty source draws nothing. `hold` keeps the last picture and starts no draw. `force` draws also when the page holds its draws: the user pressed the button. */
export function useDiagram(source: string, fontElement?: Element, mode: "draw" | "hold" | "force" = "draw"): Drawn & { pending: boolean } {
  const [drawn, setDrawn] = useState<Drawn>({ svg: "" });
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (!source) {
      setDrawn({ svg: "" });
      setPending(false);
      return;
    }
    if (mode === "hold") {
      setPending(false);
      return;
    }
    let stale = false;
    setPending(true);
    const id = `bn-diagram-${counter++}`;
    const breaker = drawBreaker();
    void enqueue(async () => {
      // A hidden page draws nothing. The measure of the draw before ends after the commit of its SVG, and a trip that it makes holds this diagram.
      await breaker.whenVisible();
      await breaker.idle();
      if (stale || (breaker.holds() && mode !== "force")) return;
      try {
        // A draw that a print asks for does not add to the budget of the page.
        const counted = !isDrawingAll();
        await breaker.run(source, async () => {
          const trimmed = await renderSvg(source, id, () => stale);
          if (trimmed === null) return;
          const fontFamily = fontElement ? getComputedStyle(fontElement).fontFamily : undefined;
          setDrawn({ svg: fontFamily ? withSVGFontFamily(trimmed, fontFamily) : trimmed, of: source });
        }, mode === "force", counted);
      } catch (error) {
        // The page holds its draws now: the state of the breaker shows the source and the notice.
        if (error instanceof NotStoredError || stale) return;
        // The last good picture stays up while the user edits, as in the package.
        setDrawn((last) => ({ svg: last.svg, ...(last.of !== undefined && { of: last.of }), ...(error === SLOW ? { slow: true } : { error: error instanceof Error ? error.message : String(error) }) }));
      } finally {
        if (!stale) setPending(false);
      }
    });
    return () => {
      stale = true;
    };
  }, [source, fontElement, mode]);
  return { ...drawn, pending };
}

const SHOWN_CHARS = 600;
const clip = (source: string): string => (source.length > SHOWN_CHARS ? `${source.slice(0, SHOWN_CHARS)}…` : source);

interface Action {
  label: string;
  testId: string;
  run: () => void;
}

function Source({ source, notice, actions }: { source: string; notice?: string; actions?: Action[] }): ReactNode {
  return (
    <div className={notice === undefined ? "bn-guard-lazy" : "bn-guard-fallback"} contentEditable={false} role={notice === undefined ? undefined : "note"}>
      {notice !== undefined && <span className="bn-guard-notice">{notice}</span>}
      {actions?.map((action) => (
        <button key={action.testId} type="button" className="bn-guard-action" data-testid={action.testId} onClick={action.run}>
          {action.label}
        </button>
      ))}
      <code className="bn-guard-source">{clip(source)}</code>
    </div>
  );
}

const NOTICES: Record<NonNullable<ReturnType<typeof diagramFault>>, (labels: ReturnType<typeof guardLabelsOf>) => string> = {
  long: (labels) => labels.diagramLarge,
  image: (labels) => labels.diagramImage,
  config: (labels) => labels.diagramConfig,
  nodeData: (labels) => labels.diagramNodeData,
  heavy: (labels) => labels.diagramHeavy,
  type: (labels) => labels.diagramType,
};

type Labels = ReturnType<typeof guardLabelsOf>;
type Fault = ReturnType<typeof diagramFault>;

function noticeOf(fault: Fault, held: boolean, tripped: boolean, slow: boolean | undefined, labels: Labels): string | undefined {
  if (fault !== null) return NOTICES[fault](labels);
  if (held) return tripped ? labels.diagramTrip : labels.diagramNoStore;
  return slow ? labels.diagramSlow : undefined;
}

function actionsOf(held: boolean, tripped: boolean, labels: Labels, source: string, release: (source: string) => void, allowDraws: () => void): Action[] | undefined {
  if (!held) return undefined;
  return [
    { label: labels.diagramDraw, testId: "diagram-draw", run: () => release(source) },
    // Without a storage, a click on the second control cannot change the state.
    ...(tripped ? [{ label: labels.diagramDrawAll, testId: "diagram-draw-all", run: allowDraws }] : []),
  ];
}

const showsSource = (idle: boolean, near: boolean, pending: boolean | undefined, ready: boolean): boolean => idle && (!near || !!pending || !ready);

function DiagramView(props: Props) {
  const source = plainContentToString(props.block.content).trim();
  const labels = guardLabelsOf(props.editor);
  const dict = getDiagramDictionary(props.editor).block;
  const fault = diagramFault(source);
  const [watch, near] = useNear();
  const breaker = drawBreaker();
  useSyncExternalStore(breaker.subscribe, breaker.snapshot);
  // The user asked for this exact source with the button.
  const [released, setReleased] = useState<string | null>(null);
  const tripped = breaker.isTripped();
  const holds = breaker.holds();
  const drawing = useDiagram(fault === null && near && breaker.isReady() ? source : "", props.editor.domElement, !holds ? "draw" : released === source ? "force" : "hold");
  // A picture that exists stays, also after a trip. A source with no picture waits for the button.
  const held = fault === null && source !== "" && holds && released !== source && drawing.of !== source;
  const { svg, error, pending, slow } = drawing;
  const notice = noticeOf(fault, held, tripped, slow, labels);
  const actions = actionsOf(held, tripped, labels, source, setReleased, () => breaker.allowDraws());
  const shown = fault === null && svg !== "" && !held;
  const waiting = showsSource(fault === null && !held, near, pending, breaker.isReady()) && error === undefined;
  return (
    <div ref={watch}>
      <SourceBlockWithPreview
        block={props.block}
        editor={props.editor}
        contentRef={props.contentRef}
        source={source}
        preview={
          shown ? (
            <div style={{ display: "flex", justifyContent: "center" }} role="img" aria-label={dict.preview_label} dangerouslySetInnerHTML={{ __html: svg }} />
          ) : waiting ? (
            <Source source={source} />
          ) : undefined
        }
        error={notice ?? error}
        errorPreview={notice !== undefined ? <Source source={source} notice={notice} actions={actions} /> : <PreviewPlaceholder error text={dict.preview_error_text} />}
        emptySourcePlaceholder={<PreviewPlaceholder text={dict.add_source_text} />}
        sourcePlaceholder={dict.input_placeholder}
      />
    </div>
  );
}

function GuardedDiagram(props: Props) {
  const source = plainContentToString(props.block.content);
  return (
    <NodeBoundary
      resetKey={source}
      fallback={
        <div className="bn-guard-fallback" role="note">
          <span className="bn-guard-notice" contentEditable={false}>
            {guardLabelsOf(props.editor).diagramBroken}
          </span>
          <code className="bn-guard-source" ref={props.contentRef} />
        </div>
      }
    >
      <DiagramView {...props} />
    </NodeBoundary>
  );
}

/** The diagram block of the package, with the guard, the boundary, the lazy draw, and a clean SVG. The type name and the props are the same. */
export const createGuardedDiagramBlockSpec = createReactBlockSpec(createDiagramBlockConfig, {
  meta: { code: true, defining: true, isolating: false, highlight: () => "mermaid", hasPreview: true },
  experimental_keyboard: { enter: "line-break" },
  parse: parseDiagramCodeElement,
  parseContent: parseDiagramCodeContent,
  runsBefore: ["codeBlock"],
  render: GuardedDiagram,
  toExternalHTML: (props) => (
    <pre>
      <code className="language-mermaid" data-language="mermaid" ref={props.contentRef} />
    </pre>
  ),
});
