import { createBlockConfig, createBlockSpec, createExtension, defaultProps } from "@blocknote/core";
import { DOMParser as PmDomParser, type Schema } from "prosemirror-model";
import { ALIGNMENTS, COLOURS, LIMIT_STRING } from "./shape";
import "./callout.css";

export const CALLOUT_EMOJIS = ["💡", "📝", "📌", "⚠️", "❗", "❓", "✅", "❌", "ℹ️", "🔥", "⭐", "🎯", "🚀", "🔒", "📅", "💬"] as const;

const DEFAULT_EMOJI = "💡";
export type CalloutLabels = { emoji: string; colour: string; colours: Record<(typeof COLOURS)[number], string> };

export const calloutConfig = createBlockConfig(
  () =>
    ({
      type: "callout" as const,
      propSchema: {
        textAlignment: defaultProps.textAlignment,
        backgroundColor: { default: "default" as string },
        emoji: { default: DEFAULT_EMOJI as string },
      },
      content: "inline" as const,
    }) as const,
);

const oneOf = <T extends string>(list: readonly T[], value: string | null): T | undefined => list.find((item) => item === value);
// Only short text without control characters: the value goes into an attribute and into the file.
const emojiOf = (value: string | null): string => (value && value.length <= LIMIT_STRING.emoji && ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ? value : DEFAULT_EMOJI);

const isNote = (el: HTMLElement): boolean => el.tagName === "ASIDE" && el.getAttribute("role") === "note" && el.hasAttribute("data-emoji");
const isFlattened = (el: HTMLElement): boolean => el.tagName === "DIV" && el.hasAttribute("data-emoji") && el.hasAttribute("data-background-color");

/** Reads the props of the HTML of Docs: the form of its server, and the flat `div` of its client. Any other element gives undefined. */
export function parseCalloutElement(el: HTMLElement) {
  if (!isNote(el) && !isFlattened(el)) return undefined;
  return {
    emoji: emojiOf(el.getAttribute("data-emoji")),
    backgroundColor: oneOf(COLOURS, el.getAttribute("data-background-color")) ?? "default",
    textAlignment: oneOf(ALIGNMENTS, el.getAttribute("data-text-alignment")) ?? "left",
  };
}

/** The text of the callout without the emoji marker that the HTML of Docs repeats in front of it. */
export function parseCalloutContent({ el, schema }: { el: HTMLElement; schema: Schema }) {
  if (!isNote(el) && !isFlattened(el)) return undefined;
  const copy = el.cloneNode(true) as HTMLElement;
  for (const marker of Array.from(copy.querySelectorAll("button, [aria-hidden='true'], [data-emoji]"))) marker.remove();
  return PmDomParser.fromSchema(schema).parse(copy, { topNode: schema.nodes["paragraph"]!.create(), preserveWhitespace: true }).content;
}

// The id of the block whose button takes the focus when ProseMirror draws the block again.
let refocus: string | null = null;

type Editor = { isEditable: boolean; updateBlock(block: unknown, update: unknown): unknown };

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] => {
  const made = document.createElement(tag);
  if (className) made.className = className;
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  return made;
};

/** The shortcut that opens the picker from the text of a callout: the button is outside the text, so the caret cannot reach it. */
export const PICKER_SHORTCUT = "Alt+Shift+E";

interface Picker {
  open: boolean;
  setOpen(open: boolean): void;
}

/**
 * The marker of a callout: a button and, only while the picker is open, a dialog. The picker is plain DOM made on demand, so a
 * document with thousands of callouts holds one button for each and no dialog.
 */
function createMarker(editor: Editor, block: unknown, labels: CalloutLabels, initial: { emoji: string; colour: string }): { marker: HTMLElement; picker: Picker } {
  const marker = element("span", "bn-callout-marker", { contenteditable: "false" });
  const toggle = element("button", "bn-callout-emoji", { type: "button", "aria-label": labels.emoji, "aria-haspopup": "dialog", "aria-expanded": "false", "aria-keyshortcuts": PICKER_SHORTCUT });
  const current = initial;
  let popup: HTMLElement | null = null;
  toggle.textContent = current.emoji;
  const refresh = () => toggle.setAttribute("aria-disabled", String(!editor.isEditable));
  refresh();

  const closeOnOutside = (event: Event) => {
    if (!marker.contains(event.target as Node)) setOpen(false);
  };
  const leave = () => {
    setOpen(false);
    toggle.focus();
  };
  // A change of a prop makes ProseMirror draw the block again, so the focus goes to the new button.
  const choose = (button: HTMLButtonElement, apply: () => void) =>
    button.addEventListener("click", () => {
      setOpen(false);
      refocus = (block as { id: string }).id;
      apply();
      if (refocus !== null) {
        refocus = null;
        toggle.focus();
      }
    });

  const grid = (label: string): HTMLElement => element("div", "bn-callout-grid", { role: "group", "aria-label": label });
  const build = (): HTMLElement => {
    const dialog = element("div", "bn-callout-popup", { role: "dialog", "aria-label": labels.emoji });
    const emojis = grid(labels.emoji);
    for (const item of CALLOUT_EMOJIS) {
      const button = element("button", undefined, { type: "button", "aria-label": item, "aria-pressed": String(item === current.emoji) });
      button.textContent = item;
      choose(button, () => editor.updateBlock(block, { props: { emoji: item } }));
      emojis.append(button);
    }
    const colours = grid(labels.colour);
    for (const item of COLOURS) {
      const button = element("button", "bn-callout-swatch", { type: "button", "data-background-color": item, "data-swatch": item, "aria-label": labels.colours[item], "aria-pressed": String(item === current.colour) });
      choose(button, () => editor.updateBlock(block, { props: { backgroundColor: item } }));
      colours.append(button);
    }
    dialog.append(emojis, colours);
    return dialog;
  };

  function setOpen(open: boolean): void {
    if (open === (popup !== null)) return;
    if (open) {
      if (!editor.isEditable) return;
      popup = build();
      marker.append(popup);
      toggle.setAttribute("aria-expanded", "true");
      document.addEventListener("pointerdown", closeOnOutside);
      popup.querySelector("button")?.focus();
    } else {
      popup?.remove();
      popup = null;
      toggle.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", closeOnOutside);
    }
  }

  toggle.addEventListener("click", () => setOpen(popup === null));
  toggle.addEventListener("focus", refresh);
  toggle.addEventListener("pointerenter", refresh);
  // No key of the marker reaches the editor: a Tab from the button must not nest the block.
  marker.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (popup && event.key === "Escape") leave();
    else if (popup && event.key.startsWith("Arrow")) moveInGrid(event);
  });
  // A focus that moves to another element closes the popup. A click on a button of Safari moves no focus, so a null target keeps it.
  marker.addEventListener("focusout", (event) => {
    if (popup && event.relatedTarget instanceof Node && !marker.contains(event.relatedTarget)) setOpen(false);
  });
  marker.append(toggle);
  if (refocus === (block as { id: string }).id) {
    refocus = null;
    queueMicrotask(() => toggle.focus());
  }

  return {
    marker,
    picker: {
      get open() {
        return popup !== null;
      },
      setOpen,
    },
  };
}

/** The arrow keys move the focus in the buttons of the picker: left and right by one, up and down by one row of the grid. */
function moveInGrid(event: KeyboardEvent): void {
  const group = (event.target as HTMLElement).closest(".bn-callout-grid");
  if (!group) return;
  const buttons = Array.from(group.querySelectorAll("button"));
  const at = buttons.indexOf(event.target as HTMLButtonElement);
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -GRID_COLUMNS, ArrowDown: GRID_COLUMNS }[event.key];
  if (at < 0 || step === undefined) return;
  event.preventDefault();
  buttons[Math.min(buttons.length - 1, Math.max(0, at + step))]?.focus();
}
const GRID_COLUMNS = 8;
// These events of the marker still belong to the editor.
const EDITOR_EVENTS = new Set(["dragenter", "dragover", "dragleave", "drop", "copy", "cut", "paste"]);

/** The key event of the text goes to the editor, not to the block, so the shortcut is a keymap of the editor. */
const pickerShortcut = createExtension({
  key: "callout-picker-shortcut",
  keyboardShortcuts: Object.fromEntries(
    ["Alt-Shift-e", "Alt-Shift-E"].map((name) => [
      name,
      ({ editor }: { editor: { isEditable: boolean; getTextCursorPosition(): { block: { id: string; type: string } }; domElement?: HTMLElement } }) => {
        if (!editor.isEditable) return false;
        const { block } = editor.getTextCursorPosition();
        if (block.type !== "callout") return false;
        const button = editor.domElement?.querySelector<HTMLButtonElement>(`[data-node-type="blockContainer"][data-id="${CSS.escape(block.id)}"] .bn-callout-emoji`);
        if (!button) return false;
        button.click();
        return true;
      },
    ]),
  ),
});

/**
 * Our own callout, with the type name and the props of Docs. It is a plain DOM block, as the default blocks are: a React block
 * costs seconds for each thousand blocks. Its render never changes the document: the yellow of a new callout comes from the slash menu item.
 */
export function createCalloutSpec(labelsOf: (editor: { dictionary: unknown }) => CalloutLabels) {
  return createBlockSpec(calloutConfig, {
    render: (block, editor) => {
      const root = element("div", "bn-callout");
      const content = element("p", "bn-inline-content");
      const { marker, picker } = createMarker(editor as unknown as Editor, block, labelsOf(editor), { emoji: block.props.emoji, colour: block.props.backgroundColor });
      root.append(marker, content);
      return {
        dom: root,
        contentDOM: content,
        ignoreMutation: (mutation) => mutation.type !== "selection" && !content.contains(mutation.target),
        // ProseMirror must not handle a mouse event of the marker: it would move the caret and close the picker before the click.
        stopEvent: (event: Event) => root.contains(event.target as Node) && !content.contains(event.target as Node) && !EDITOR_EVENTS.has(event.type),
        destroy: () => picker.setOpen(false),
      };
    },
    toExternalHTML: (block) => {
      const aside = element("aside", undefined, {
        role: "note",
        "data-emoji": block.props.emoji,
        "data-background-color": block.props.backgroundColor,
        "data-text-alignment": block.props.textAlignment,
      });
      const paragraph = element("p");
      const mark = element("span", undefined, { "aria-hidden": "true", "data-emoji": block.props.emoji });
      mark.textContent = `${block.props.emoji} `;
      const content = element("span");
      paragraph.append(mark, content);
      aside.append(paragraph);
      return { dom: aside, contentDOM: content };
    },
    // Backspace at the start of the text makes a paragraph. The colour goes with the callout: a yellow paragraph would be a surprise.
    experimental_keyboard: { resetsTo: { type: "paragraph", props: { backgroundColor: "default" } } },
    parse: parseCalloutElement,
    parseContent: parseCalloutContent,
    // Not before "paragraph": the first block type of the schema is the default type that ProseMirror makes for bare text, such as the text of a pasted div.
    runsBefore: ["heading", "quote", "bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "codeBlock", "divider", "table", "image"],
  }, [pickerShortcut])();
}
