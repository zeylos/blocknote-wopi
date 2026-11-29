import { plainContentToString } from "@blocknote/core";
import { PreviewPlaceholder, SourceBlockWithPreview, SourceInlineContentWithPreview, createReactBlockSpec, createReactInlineContentSpec, type ReactCustomBlockRenderProps, type ReactCustomInlineContentRenderProps } from "@blocknote/react";
import {
  MathBlockInputRulesExtension,
  MathInlineInputRulesExtension,
  createMathBlockConfig,
  getMathDictionary,
  mathInlineContentConfig,
  parseBlockMathMLContent,
  parseBlockMathMLElement,
  parseInlineMathMLContent,
  parseInlineMathMLElement,
  type MathBlockConfig,
} from "@blocknote/math-block";
import { createElement, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { guardLabelsOf, type GuardDictionary } from "./dictionary";
import { formulaFault, formulaLimit } from "./guards";
import { copyMathML } from "./formula-copy";
import { formulaRenderer, type FormulaState, type Slot } from "./formula-service";
import { NodeBoundary, useZone } from "./near";
import "./guarded.css";

type BlockProps = ReactCustomBlockRenderProps<MathBlockConfig>;
type InlineProps = ReactCustomInlineContentRenderProps<typeof mathInlineContentConfig, never>;

// The text of a formula that the page does not draw. Only its start goes into the page: the popup of the editor holds all of it.
const SHOWN_CHARS = 600;
const clip = (source: string): string => (source.length > SHOWN_CHARS ? `${source.slice(0, SHOWN_CHARS)}…` : source);

// The memo keeps the KaTeX DOM in place when the node renders again, so a click on the formula still reaches it.
const Formula = memo(function Formula({ html }: { html: string }) {
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
});

function Source({ source, notice, inline }: { source: string; notice?: string; inline: boolean }): ReactNode {
  const Wrapper = inline ? "span" : "div";
  return (
    <Wrapper className={notice === undefined ? "bn-guard-lazy" : "bn-guard-fallback"} contentEditable={false} role={notice === undefined ? undefined : "note"}>
      {notice !== undefined && <span className="bn-guard-notice">{notice}</span>}
      <code className="bn-guard-source">{clip(source)}</code>
    </Wrapper>
  );
}

function Broken({ contentRef, notice, inline }: { contentRef: (node: HTMLElement | null) => void; notice: string; inline: boolean }): ReactNode {
  const Wrapper = inline ? "span" : "div";
  return (
    <Wrapper className="bn-guard-fallback" role="note">
      <span className="bn-guard-notice" contentEditable={false}>
        {notice}
      </span>
      <code className="bn-guard-source" ref={contentRef} />
    </Wrapper>
  );
}

interface Drawn {
  /** The reason why the page shows the source and not the formula, in the language of the editor. */
  notice: string | undefined;
  html: string;
  error: string | undefined;
}

const NOTHING: Drawn = { notice: undefined, html: "", error: undefined };
const IDLE: FormulaState = { kind: "idle" };

// A node asks the worker for its formula only when it is near the visible part. It keeps the drawing a while after it leaves the near zone.
function useFormula(source: string, inline: boolean, enabled: boolean, near: boolean, keep: boolean): FormulaState {
  const [state, setState] = useState<FormulaState>(IDLE);
  const slot = useRef<Slot | null>(null);
  useEffect(() => {
    const own = formulaRenderer().open(setState);
    slot.current = own;
    return () => {
      own.close();
      slot.current = null;
    };
  }, []);
  const holding = state.kind === "drawn" || state.kind === "error";
  const wanted = enabled && source !== "" && (near || (keep && holding));
  useEffect(() => {
    if (wanted) slot.current?.want(source, inline);
    else slot.current?.idle();
  }, [wanted, source, inline]);
  return enabled ? state : IDLE;
}

function useDrawn(source: string, inline: boolean, near: boolean, keep: boolean, labels: GuardDictionary): Drawn {
  const fault = formulaFault(source, !inline);
  const state = useFormula(source, inline, fault === null, near, keep);
  if (fault !== null) return { ...NOTHING, notice: fault === "macro" ? labels.formulaMacro : labels.formulaLarge };
  switch (state.kind) {
    case "drawn":
    case "pending":
      return { ...NOTHING, html: state.html };
    case "error":
      return { ...NOTHING, html: state.html, error: state.message };
    case "large":
      return { ...NOTHING, notice: labels.formulaLarge };
    case "slow":
      return { ...NOTHING, notice: labels.formulaSlow };
    case "budget":
      return { ...NOTHING, notice: labels.formulaBudget };
    case "unavailable":
      return { ...NOTHING, notice: labels.formulaUnavailable };
    default:
      return NOTHING;
  }
}

// A block that gives its markup back keeps its height, so the page below does not jump.
function useKeptHeight(drawn: boolean): [(element: HTMLElement | null) => void, number | undefined] {
  const box = useRef<HTMLElement | null>(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    if (drawn && box.current) height.current = box.current.offsetHeight;
  });
  const ref = useCallback((element: HTMLElement | null) => {
    box.current = element;
  }, []);
  return [ref, drawn ? undefined : height.current || undefined];
}

function MathBlockView(props: BlockProps) {
  const source = plainContentToString(props.block.content).trim();
  const [watch, near, keep] = useZone();
  const { notice, html, error } = useDrawn(source, false, near, keep, guardLabelsOf(props.editor));
  const [measure, minHeight] = useKeptHeight(html !== "");
  const box = useCallback(
    (element: HTMLElement | null) => {
      watch(element);
      measure(element);
    },
    [watch, measure],
  );
  const dict = getMathDictionary(props.editor).block;
  return (
    <div ref={box} style={minHeight ? { minHeight } : undefined}>
      <SourceBlockWithPreview
        block={props.block}
        editor={props.editor}
        contentRef={props.contentRef}
        source={source}
        preview={notice ? undefined : html ? <Formula html={html} /> : error || source === "" ? undefined : <Source source={source} inline={false} />}
        error={notice ?? error}
        errorPreview={notice ? <Source source={source} notice={notice} inline={false} /> : <PreviewPlaceholder error text={dict.preview_error_text} />}
        emptySourcePlaceholder={<PreviewPlaceholder text={dict.add_source_text} />}
        sourcePlaceholder={dict.input_placeholder}
      />
    </div>
  );
}

function MathInlineView(props: InlineProps) {
  const source = props.inlineContent.content.trim();
  const [watch, near, keep] = useZone();
  const { notice, html, error } = useDrawn(source, true, near, keep, guardLabelsOf(props.editor));
  const dict = getMathDictionary(props.editor).inline;
  return (
    <span ref={watch}>
      <SourceInlineContentWithPreview
        editor={props.editor}
        contentRef={props.contentRef}
        node={props.node}
        getPos={props.getPos}
        source={source}
        preview={notice ? undefined : html ? <Formula html={html} /> : error || source === "" ? undefined : <Source source={source} inline />}
        error={notice ?? error}
        errorPreview={notice ? <Source source={source} notice={notice} inline /> : <PreviewPlaceholder error text={dict.preview_error_text} />}
        emptySourcePlaceholder={<PreviewPlaceholder text={dict.add_source_text} />}
        sourcePlaceholder={dict.input_placeholder}
      />
    </span>
  );
}

function GuardedBlock(props: BlockProps) {
  const source = plainContentToString(props.block.content);
  return (
    <NodeBoundary resetKey={source} fallback={<Broken contentRef={props.contentRef} notice={guardLabelsOf(props.editor).formulaBroken} inline={false} />}>
      <MathBlockView {...props} />
    </NodeBoundary>
  );
}

function GuardedInline(props: InlineProps) {
  return (
    <NodeBoundary resetKey={props.inlineContent.content} fallback={<Broken contentRef={props.contentRef} notice={guardLabelsOf(props.editor).formulaBroken} inline />}>
      <MathInlineView {...props} />
    </NodeBoundary>
  );
}

// The copy of a formula cannot wait for the worker. It uses a finished render, or it writes the source. It never throws.
function PlainSource({ source, inline }: { source: string; inline: boolean }): ReactNode {
  return inline ? <code>{source}</code> : <pre><code>{source}</code></pre>;
}

const mathElement = (display: "block" | "inline", source: string, inner: string): ReactNode =>
  createElement("math", { xmlns: "http://www.w3.org/1998/Math/MathML", display, alttext: source, dangerouslySetInnerHTML: { __html: inner } });

function externalFormula(source: string, inline: boolean): ReactNode {
  try {
    if (formulaLimit(source, !inline) !== null) return <PlainSource source={source} inline={inline} />;
    return mathElement(inline ? "inline" : "block", source, copyMathML(source, inline));
  } catch {
    return <PlainSource source={source} inline={inline} />;
  }
}

const externalBlock = (props: BlockProps): ReactNode => externalFormula(plainContentToString(props.block.content), false);

const externalInline = (props: InlineProps): ReactNode => externalFormula(props.inlineContent.content, true);

/** The math block of the package, with the guard, the boundary, and the lazy draw around its render. The type name and the props are the same. */
export const createGuardedMathBlockSpec = createReactBlockSpec(
  createMathBlockConfig,
  {
    meta: { code: true, defining: true, isolating: false, highlight: () => "latex", hasPreview: true },
    parse: parseBlockMathMLElement,
    parseContent: parseBlockMathMLContent,
    render: GuardedBlock,
    toExternalHTML: externalBlock,
  },
  [MathBlockInputRulesExtension],
);

export const createGuardedInlineMathSpec = () =>
  createReactInlineContentSpec(
    mathInlineContentConfig,
    {
      meta: { code: true, highlight: () => "latex", hasPreview: true },
      parse: parseInlineMathMLElement,
      parseContent: parseInlineMathMLContent,
      render: GuardedInline,
      toExternalHTML: externalInline,
    },
    [MathInlineInputRulesExtension],
  );
