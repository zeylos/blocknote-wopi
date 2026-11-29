import { Awareness } from "y-protocols/awareness";
import { expect, vi } from "vitest";
import * as Y from "yjs";
import { createCollabEditor, type ImageExtras } from "../../../src/app/CollabEditor";
import { blocksOf, seedDocument } from "../../../src/app/model";
import { createPasteHandler, type PasteOptions } from "../../../src/app/pasteHandler";
import { markdownProfile } from "../../../src/profiles/markdown";
import type { Profile } from "../../../src/profiles";
import { installDomPolyfills } from "../../markdown/support/dom";
import { tick } from "../../markdown/support/editor";
import { roundTrip } from "./roundtrip";

installDomPolyfills();

export async function open(markdown: string, profile: Profile = markdownProfile, images: ImageExtras = {}) {
  const doc = new Y.Doc();
  seedDocument(profile, doc, profile.parse(new TextEncoder().encode(markdown)));
  const onMedia = vi.fn();
  const onNotice = vi.fn();
  const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en", onMedia, onNotice, images);
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  editor.isEditable = true;
  await tick(4);
  return { doc, editor, onMedia, onNotice, el, profile };
}

export type Opened = Awaited<ReturnType<typeof open>>;

export function clip(items: Record<string, string>, files: boolean | File[] = false): ClipboardEvent {
  const list = Array.isArray(files) ? files : [];
  const types = [...Object.keys(items), ...(files === true || list.length > 0 ? ["Files"] : [])];
  return { clipboardData: { types, files: list, getData: (type: string) => items[type] ?? "" } } as unknown as ClipboardEvent;
}

/** Runs the paste handler of the product on the editor, with the notices of `opened`. */
export function paste(opened: Opened, items: Record<string, string>, files: boolean | File[] = false, profile: Profile = opened.profile, extra: Partial<PasteOptions> = {}): boolean | undefined {
  const handler = createPasteHandler(profile, { onMediaDropped: opened.onMedia, onNotice: opened.onNotice, ...extra });
  return handler({ event: clip(items, files), editor: opened.editor as never });
}

export function expectRoundTrip(opened: Opened): void {
  const { before, after } = roundTrip(opened.profile, opened.doc);
  expect(after).toEqual(before);
}

/** The Markdown file that the product would write now. */
export const fileText = (opened: Opened): string => roundTrip(opened.profile, opened.doc).text;

export const types = (opened: Opened) => (opened.editor.document as unknown as { type: string }[]).map((b) => b.type);
export const blocksJson = (opened: Opened) => JSON.stringify(blocksOf(opened.profile, opened.doc));

interface Inline {
  text?: string;
  content?: Inline[];
}
const inlineText = (items: Inline[]): string => items.map((item) => item.text ?? (item.content ? inlineText(item.content) : "")).join("");

/** The text of each top-level block of the editor, with the text of the links. */
export const texts = (opened: Opened): string[] =>
  (opened.editor.document as unknown as { content?: Inline[] }[]).map((b) => (Array.isArray(b.content) ? inlineText(b.content) : ""));
