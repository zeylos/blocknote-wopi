import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs, defaultStyleSpecs, withPageBreak } from "@blocknote/core";
import { insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import { getPageBreakReactSlashMenuItems, type DefaultReactSuggestionItem } from "@blocknote/react";
import { defaultMermaidOptions, getDiagramSlashMenuItems, initializeMermaid } from "@blocknote/diagram-block";
import { getMathSlashMenuItems } from "@blocknote/math-block";
import "@blocknote/math-block/style.css";
import mermaid from "mermaid";
import { createCalloutSpec } from "./callout";
import { createGuardedDiagramBlockSpec } from "./diagram";
import { createGuardedInlineMathSpec, createGuardedMathBlockSpec } from "./math";
import { calloutDictionaryOf, calloutLabelsOf, docsDictionary, imageLabelsOf } from "./dictionary";
import { createAudioSpec, createFileSpec, createVideoSpec } from "./media";
import { assetIdOfUrl } from "./mediaHost";
import { attachImagePreview } from "./imagePreview";
import { MISSING_IMAGE } from "./missing";
import type { AnyBlockNoteSchema } from "../types";

// The page has its own video, audio, and file blocks (`media.ts`): the render of BlockNote loads each address at once, and its file block has no download.
function omit<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Omit<T, K> {
  const copy = { ...source };
  for (const key of keys) delete copy[key];
  return copy;
}
const baseBlockSpecs = omit(defaultBlockSpecs, ["video", "audio", "file"]);

// The page shows `MISSING_IMAGE` for an address that it cannot load. The picture gets a text for a screen reader.
type ImageRender = (block: { props: { name?: string } }, editor: { dictionary: unknown }) => { dom: HTMLElement; destroy?: () => void };
const imageImplementation = defaultBlockSpecs.image.implementation as unknown as { render: ImageRender };
type ImageProps = { url: string; name: string; caption: string; showPreview: boolean; previewWidth?: number; backgroundColor?: string; textAlignment?: string };

// The default copy HTML makes a live `<img>` with any address of the block, so the browser would decode a user SVG. Only an `asset:` address goes out.
function imageExternalHtml(block: { props: ImageProps }): { dom: HTMLElement } {
  const { url, name, caption, showPreview, previewWidth, backgroundColor, textAlignment } = block.props;
  const mark = (dom: HTMLElement) => {
    if (backgroundColor && backgroundColor !== "default") dom.setAttribute("data-background-color", backgroundColor);
    if (textAlignment && textAlignment !== "left") dom.setAttribute("data-text-alignment", textAlignment);
    return { dom };
  };
  if (!url) return mark(document.createElement("img"));
  const asset = assetIdOfUrl(url) !== null;
  let shown: HTMLElement;
  if (showPreview) {
    const picture = document.createElement("img");
    if (asset) picture.setAttribute("src", url);
    picture.alt = name || "";
    if (previewWidth) picture.width = previewWidth;
    shown = picture;
  } else {
    shown = document.createElement("a");
    if (asset) shown.setAttribute("href", url);
    shown.textContent = name || (asset ? url : "");
  }
  if (!caption) return mark(shown);
  const wrapper = document.createElement(showPreview ? "figure" : "div");
  const text = document.createElement(showPreview ? "figcaption" : "p");
  text.textContent = caption;
  wrapper.append(shown, text);
  return mark(wrapper);
}

const inPreviewButton = (target: EventTarget | null) => target instanceof Element && target.closest(".bn-image-preview-open") !== null;

const imageSpec = {
  ...defaultBlockSpecs.image,
  implementation: {
    ...defaultBlockSpecs.image.implementation,
    toExternalHTML: imageExternalHtml,
    render: function (this: { renderType?: string }, block, editor) {
      const made = imageImplementation.render(block, editor);
      const picture = made.dom.querySelector("img");
      if (!picture) return made;
      const label = () => {
        if (picture.getAttribute("src") !== MISSING_IMAGE) return picture.removeAttribute("data-missing");
        const name = block.props.name ? `: ${block.props.name}` : "";
        picture.alt = `${imageLabelsOf(editor).missing}${name}`;
        picture.setAttribute("data-missing", "true");
      };
      const observer = new MutationObserver(label);
      observer.observe(picture, { attributes: true, attributeFilter: ["src"] });
      if (this?.renderType !== "nodeView") return made;
      const labels = imageLabelsOf(editor);
      const detach = attachImagePreview({
        picture: picture as HTMLImageElement,
        block: made.dom,
        labels: { open: labels.previewOpen, close: labels.previewClose, dialog: labels.preview },
        caption: () => made.dom.querySelector(".bn-file-caption")?.textContent ?? "",
      });
      return {
        ...made,
        ignoreMutation: (mutation: { type: string; target: Node }) => mutation.type !== "selection" || inPreviewButton(mutation.target),
        stopEvent: (event: Event) => inPreviewButton(event.target),
        destroy: () => {
          observer.disconnect();
          detach();
          made.destroy?.();
        },
      };
    } as ImageRender,
  },
} as unknown as typeof defaultBlockSpecs.image;

// The default code mark excludes every other mark, so "bold and code" would fail the schema check of a real editor.
const code = {
  ...defaultStyleSpecs.code,
  implementation: { ...defaultStyleSpecs.code.implementation, mark: defaultStyleSpecs.code.implementation.mark.extend({ excludes: "code" }) },
} as typeof defaultStyleSpecs.code;

// A diagram text is user content. Mermaid draws it with its strict security level: no script, no event handler, no HTML label, no
// link with a script address. A diagram cannot change this level (it is a protected key). The package takes its default options
// the first time that it draws, so it starts first, and our call comes after it and holds: the package asks only once.
initializeMermaid();
mermaid.initialize({
  ...defaultMermaidOptions,
  startOnLoad: false,
  suppressErrorRendering: true,
  securityLevel: "strict",
  // Strict mode keeps an `img` in a label (it only removes the handlers). The page policy blocks the request, but the label
  // must not even ask for a remote file, so the sanitiser drops each tag and attribute that loads one.
  dompurifyConfig: {
    FORBID_TAGS: ["style", "img", "image", "picture", "source", "video", "audio", "track", "iframe", "frame", "object", "embed", "link", "base", "form", "input", "button", "textarea", "select"],
    FORBID_ATTR: ["src", "srcset", "poster", "data", "background", "action", "formaction"],
    ALLOW_DATA_ATTR: false,
  },
});

const schema = withPageBreak(
  BlockNoteSchema.create({
    blockSpecs: {
      ...baseBlockSpecs,
      image: imageSpec,
      video: createVideoSpec(),
      audio: createAudioSpec(),
      file: createFileSpec(),
      callout: createCalloutSpec(calloutLabelsOf),
      mathBlock: createGuardedMathBlockSpec(),
      diagram: createGuardedDiagramBlockSpec(),
    },
    inlineContentSpecs: { ...defaultInlineContentSpecs, math: createGuardedInlineMathSpec() },
    styleSpecs: { ...defaultStyleSpecs, code },
  }),
);

export const docsSchema = schema as unknown as AnyBlockNoteSchema;

type Item = DefaultReactSuggestionItem;

/** The slash menu items of the four additions. The yellow of a new callout is set here, not by the block. */
export function docsSlashItems(editor: never): Item[] {
  const dict = calloutDictionaryOf(editor);
  const callout: Item = {
    key: "callout",
    ...dict.slash_menu,
    icon: <span aria-hidden="true">💡</span>,
    onItemClick: () => {
      const block = insertOrUpdateBlockForSlashMenu(editor as never, { type: "callout", props: { backgroundColor: "yellow" } } as never);
      (editor as { setTextCursorPosition(id: string, placement: "end"): void }).setTextCursorPosition(block.id, "end");
    },
  } as Item;
  const keyed = (items: Omit<Item, "key">[], keys: string[]): Item[] => items.map((item, i) => ({ ...item, key: keys[i]! }) as Item);
  return [
    callout,
    ...getPageBreakReactSlashMenuItems(editor as never),
    ...keyed(getMathSlashMenuItems(editor as never), ["math_block", "inline_math"]),
    ...keyed(getDiagramSlashMenuItems(editor as never), ["diagram"]),
  ];
}

export { docsDictionary };
