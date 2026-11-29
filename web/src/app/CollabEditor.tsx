import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteView } from "@blocknote/mantine";
import { TextSelection } from "prosemirror-state";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import type { Profile } from "../profiles";
import type { AssetClient, ImageNotice } from "./assets";
import { userColour } from "./colour";
import { storesAssets } from "./features";
import { TEXT_HELP_ID, isPlainText, profileDictionary, profileViewEditorOptions, profileViewProps } from "./editorOptions";
import { FeatureMenus } from "./menus";
import { FRAGMENT_NAME } from "./model";
import { translator, type Locale } from "./i18n";
import { LinkGuard } from "./LinkGuard";
import { MAX_PASTED_IMAGES, cleanCopyData, createUploadFile, pasteImageFiles, redrawImages, refuseFileDrop, takeFileDrop } from "./images";
import { createPasteHandler, createPlacer, type PasteNotice } from "./pasteHandler";
import { PasteLimitError } from "./pasteLimits";
import type { LooseBlock } from "./paste";
import { watchCursor } from "./editorCursor";
import { syncEditableControls } from "./editableControls";
import { useEditorInset } from "./pageInset";

export interface EditorUser {
  id: string;
  name: string;
}

// The relay replaces the awareness field `user` with the id and the name. The colour comes from the id.
function renderCursor(user: { id?: string; name: string }): HTMLElement {
  const colour = userColour(user.id ?? user.name);
  const base = document.createElement("span");
  base.classList.add("bn-collaboration-cursor__base");
  const caret = document.createElement("span");
  caret.setAttribute("contentEditable", "false");
  caret.classList.add("bn-collaboration-cursor__caret");
  caret.style.backgroundColor = colour;
  const label = document.createElement("span");
  label.classList.add("bn-collaboration-cursor__label");
  label.style.backgroundColor = colour;
  label.style.color = "#ffffff";
  label.textContent = user.name;
  caret.appendChild(label);
  base.append("⁠", caret, "⁠");
  return base;
}

interface DropEvent {
  dataTransfer: DataTransfer | null;
  clientX: number;
  clientY: number;
  preventDefault(): void;
  stopPropagation(): void;
}

/** Puts the cursor at the point of a drop. A point that is not in the text leaves the cursor where it was. */
function moveCursorTo(editor: BlockNoteEditor, x: number, y: number): void {
  try {
    const view = editor.prosemirrorView;
    const at = view?.posAtCoords({ left: x, top: y });
    if (view && at) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(at.pos))));
  } catch {
    // The files go in at the cursor.
  }
}

/**
 * A drop of more image files than a paste can upload does not reach BlockNote, because BlockNote uploads each file. The first files go in
 * at the drop place through the paste path, and the user gets the notice for the rest. It returns true when it took the drop.
 */
export function capFileDrop(event: DropEvent, editor: BlockNoteEditor, assets: AssetClient, notify: (notice: ImageNotice, detail?: string) => void): boolean {
  const data = event.dataTransfer;
  const files = data ? [...data.files] : [];
  if (files.length <= MAX_PASTED_IMAGES) return false;
  event.preventDefault();
  event.stopPropagation();
  moveCursorTo(editor, event.clientX, event.clientY);
  pasteImageFiles(editor as never, files, assets, notify).catch((error: unknown) => {
    console.error("drop:", error);
    notify("failed");
  });
  return true;
}

export interface ImageExtras {
  /** The images of the file. Without it the editor stores no image. */
  assets?: AssetClient;
  onImageNotice?: (notice: ImageNotice, detail?: string) => void;
}

export function createCollabEditor(
  profile: Profile,
  doc: Y.Doc,
  awareness: Awareness,
  user: EditorUser,
  locale: Locale,
  onMediaDropped: () => void = () => undefined,
  onPasteNotice: (notice: PasteNotice) => void = () => undefined,
  { assets, onImageNotice }: ImageExtras = {},
): BlockNoteEditor {
  const made: { editor?: BlockNoteEditor } = {};
  const notify = (notice: ImageNotice, detail?: string) => onImageNotice?.(notice, detail);
  const images = storesAssets(profile.features) ? assets : undefined;
  const options = withCollaboration({
    ...profileViewEditorOptions(profile, { help: true, assets: images, notify }),
    ...(images ? { uploadFile: createUploadFile(images, () => made.editor as never, notify) } : {}),
    dictionary: profileDictionary(profile, locale),
    pasteHandler: createPasteHandler(profile, { onMediaDropped, onNotice: onPasteNotice, assets: images, onImageNotice: notify }),
    // BlockNote opens each link itself, also a #fragment. `LinkGuard` and the link toolbar of `menus.tsx` open the permitted ones.
    links: { onClick: () => true },
    collaboration: {
      fragment: doc.getXmlFragment(FRAGMENT_NAME),
      user: { id: user.id, name: user.name, color: userColour(user.id) },
      provider: { awareness },
      renderCursor,
    },
  } as never);
  made.editor = BlockNoteEditor.create(options as never) as unknown as BlockNoteEditor;
  return made.editor;
}

interface Props {
  profile: Profile;
  doc: Y.Doc;
  awareness: Awareness;
  user: EditorUser;
  locale: Locale;
  editable: boolean;
  /** Called when a paste or a drop removed an image or another medium. */
  onMediaDropped?: () => void;
  /** Called when a paste lost its format or went in as plain text only. */
  onPasteNotice?: (notice: PasteNotice) => void;
  /** Called when an image upload failed or a paste dropped an image. */
  onImageNotice?: (notice: ImageNotice, detail?: string) => void;
  /** The images of the file, for a profile that stores images. */
  assets?: AssetClient;
  /** True only when the page configuration has `testHooks`: the editor goes to `window.__blocknoteWopi.editor`. */
  exposeEditor?: boolean;
  /** Called with the editor when it exists, and with null when it goes away. The File menu reads the document from it. */
  onEditor?: (editor: BlockNoteEditor | null) => void;
}

/** An editor bound to one document. Give it a new `key` when the document changes. */
export function CollabEditor({ profile, doc, awareness, user, locale, editable, onMediaDropped, onPasteNotice, onImageNotice, assets, exposeEditor, onEditor }: Props) {
  const { id, name } = user;
  useEditorInset();
  const media = useRef(onMediaDropped);
  media.current = onMediaDropped;
  const pasteNotice = useRef(onPasteNotice);
  pasteNotice.current = onPasteNotice;
  const imageNotice = useRef(onImageNotice);
  imageNotice.current = onImageNotice;
  const editor = useMemo(
    () =>
      createCollabEditor(profile, doc, awareness, { id, name }, locale, () => media.current?.(), (notice) => pasteNotice.current?.(notice), {
        assets,
        onImageNotice: (notice, detail) => imageNotice.current?.(notice, detail),
      }),
    [profile, doc, awareness, id, name, locale, assets],
  );
  // The `editable` prop of `BlockNoteView` remounts the editor view at each change, which costs seconds in a large document.
  useLayoutEffect(() => {
    editor.isEditable = editable;
    const dom = editor.domElement;
    if (!dom) return;
    if (editable) dom.setAttribute("tabindex", "0");
    else dom.removeAttribute("tabindex");
    syncEditableControls(dom, editable);
  }, [editor, editable]);
  const reportEditor = useRef(onEditor);
  reportEditor.current = onEditor;
  useEffect(() => {
    reportEditor.current?.(editor);
    const stop = watchCursor(editor);
    return () => {
      stop();
      reportEditor.current?.(null);
    };
  }, [editor]);
  useEffect(() => assets?.onRestored((id) => redrawImages(editor as never, id, (url) => assets.resolve(url))), [editor, assets]);
  useEffect(() => {
    const hooks = window.__blocknoteWopi;
    if (!exposeEditor || !hooks) return;
    hooks.editor = editor;
    return () => {
      if (hooks.editor === editor) delete hooks.editor;
    };
  }, [editor, exposeEditor]);
  // A profile with no images makes no block of a dropped file: the page tells the user why. A profile with media takes each drop of files
  // itself. A profile with images only lets BlockNote upload the image files and stops a drop that holds another file.
  const placer = useMemo(() => createPlacer(profile), [profile]);
  const acceptDrop = (blocks: LooseBlock[]): boolean => {
    try {
      placer.checkLimits(editor as never, blocks);
      return true;
    } catch (error) {
      if (!(error instanceof PasteLimitError)) throw error;
      pasteNotice.current?.("refused");
      return false;
    }
  };
  const onDropCapture = (event: React.DragEvent) => {
    if (!editable) return;
    if (!storesAssets(profile.features)) {
      if (event.dataTransfer.types.includes("Files")) media.current?.();
    } else {
      const notify = (notice: ImageNotice, detail?: string) => imageNotice.current?.(notice, detail);
      if (profile.features.media === true) takeFileDrop(event, editor as never, assets, notify, moveCursorTo as never, acceptDrop);
      else if (!refuseFileDrop(event, notify) && assets) capFileDrop(event, editor, assets, notify);
    }
  };
  const onCopy = (event: React.ClipboardEvent) => {
    if (assets) cleanCopyData(event.clipboardData, assets);
  };
  return (
    <div className="drop-scope" data-profile={profile.id} onDropCapture={onDropCapture} onCopy={onCopy} onCut={onCopy}>
    <LinkGuard>
      {isPlainText(profile.features) && (
        <span id={TEXT_HELP_ID} className="visually-hidden">
          {editable ? translator(locale)("textEditorHelp") : ""}
        </span>
      )}
      <BlockNoteView
        editor={editor as never}
        theme="light"
        formattingToolbar={false}
        slashMenu={false}
        sideMenu={false}
        linkToolbar={false}
        {...profileViewProps(profile.features)}
      >
        <FeatureMenus features={profile.features} editable={editable} extras={profile.extras} />
      </BlockNoteView>
    </LinkGuard>
    </div>
  );
}
