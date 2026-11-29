import type { BlockNoteEditor, BlockSchema, InlineContentSchema, StyleSchema } from "@blocknote/core";
import { filterSuggestionItems, SideMenuExtension } from "@blocknote/core/extensions";
import {
  BasicTextStyleButton,
  BlockColorsItem,
  DragHandleMenu,
  FilePanel,
  FilePanelController,
  FormattingToolbar,
  FormattingToolbarController,
  UploadTab,
  type FilePanelProps,
  LinkToolbarController,
  NestBlockButton,
  RemoveBlockItem,
  SideMenu,
  SideMenuController,
  SuggestionMenuController,
  TableColumnHeaderItem,
  TableRowHeaderItem,
  blockTypeSelectItems,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  useExtensionState,
} from "@blocknote/react";
import { isValidElement, useState, type ComponentProps, type ReactElement } from "react";
import type { ProfileExtras, ProfileFeatures } from "../profiles";
import { filterBlockTypeItems, filterSlashItems, storesAssets, toolbarKeyAllowed } from "./features";
import { indentAllowed } from "./guards";
import { GuardedLinkToolbar } from "./LinkToolbar";
import { mediaHostOf } from "../profiles/docs/mediaHost";

const DOWNLOAD_BLOCKS = new Set(["video", "audio", "file"]);

type AnyEditor = BlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>;

function GuardedNestButton({ features }: { features: ProfileFeatures }) {
  const editor = useBlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>();
  const allowed = useEditorState({
    editor,
    selector: ({ editor }) => editor.isEditable && indentAllowed(editor as never, features),
  });
  return allowed ? <NestBlockButton /> : null;
}

/** The panel of an image block: the upload tab only. The embed tab would store any address that a user types. */
function UploadOnlyFilePanel(props: FilePanelProps) {
  const editor = useBlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>();
  const [loading, setLoading] = useState(false);
  const tabs = [{ name: editor.dictionary.file_panel.upload.title, tabPanel: <UploadTab {...props} setLoading={setLoading} /> }];
  return <FilePanel {...props} tabs={tabs} defaultOpenTab={tabs[0]!.name} data-loading={loading} />;
}

/** The download button of a video, audio, or file block. It gives the bytes as a download and never opens an address. */
function DownloadButton() {
  const editor = useBlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>();
  const Components = useComponentsContext()!;
  const block = useEditorState({
    editor,
    selector: ({ editor }) => {
      const selected = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
      const only = selected.length === 1 ? (selected[0] as { type: string; props: { url?: unknown; name?: unknown } }) : undefined;
      return only && DOWNLOAD_BLOCKS.has(only.type) && typeof only.props.url === "string" && only.props.url !== "" ? only : undefined;
    },
  });
  const host = mediaHostOf(editor);
  if (!block || !host) return null;
  const tooltips = (editor.dictionary.formatting_toolbar as { file_download?: { tooltip: Record<string, string> } }).file_download?.tooltip ?? {};
  const label = tooltips[block.type] ?? tooltips["file"] ?? "Download";
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label={label}
      mainTooltip={label}
      icon={
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
          <path d="M3 19h18v2H3v-2zm10-5.8L19.2 7 20.6 8.4 12 17 3.4 8.4 4.8 7 11 13.2V2h2v11.2z" />
        </svg>
      }
      onClick={() => {
        editor.focus();
        void host.download(String(block.props.url), String(block.props.name ?? ""));
      }}
    />
  );
}

function toolbarItems(features: ProfileFeatures, editor: AnyEditor): ReactElement[] {
  const select = filterBlockTypeItems(blockTypeSelectItems(editor), features);
  const items = getFormattingToolbarItems(select).filter((item) => isValidElement(item) && toolbarKeyAllowed(String(item.key), features));
  const out: ReactElement[] = items.map((item) => {
    if (item.key === "nestBlockButton") return <GuardedNestButton key="nestBlockButton" features={features} />;
    return item.key === "fileDownloadButton" ? <DownloadButton key="fileDownloadButton" /> : item;
  });
  if (features.styles.includes("code")) {
    const at = out.findIndex((item) => item.key === "strikeStyleButton");
    out.splice(at < 0 ? out.length : at + 1, 0, <BasicTextStyleButton key="codeStyleButton" basicTextStyle="code" />);
  }
  return out;
}

// BlockNote 0.57 shifts the side menu down for the levels 1 to 3 only: (line height - 30px menu) / 2 + 18px heading padding.
const HEADING_MENU_SHIFT: Record<number, number> = { 4: 15, 5: 13.8, 6: 12.6 };
const MENU_STYLE = { zIndex: 20 };

function ShiftedSideMenu({ sideMenu }: { sideMenu: ComponentProps<typeof SideMenuController>["sideMenu"] }) {
  const shift = useExtensionState(SideMenuExtension, {
    selector: (state) => (state?.block?.type === "heading" ? HEADING_MENU_SHIFT[(state.block.props as { level: number }).level] : undefined),
  });
  return <SideMenuController sideMenu={sideMenu} floatingUIOptions={{ elementProps: { style: shift ? { ...MENU_STYLE, marginTop: shift } : MENU_STYLE } }} />;
}

/** The menus of the editor, limited to what the file type permits. */
export function FeatureMenus({ features, editable, extras }: { features: ProfileFeatures; editable: boolean; extras?: ProfileExtras }) {
  const editor = useBlockNoteEditor<BlockSchema, InlineContentSchema, StyleSchema>();
  const dict = editor.dictionary;
  if (!editable || !features.menus) return null;
  return (
    <>
      <FormattingToolbarController formattingToolbar={() => <FormattingToolbar>{toolbarItems(features, editor)}</FormattingToolbar>} />
      <LinkToolbarController linkToolbar={GuardedLinkToolbar} />
      {storesAssets(features) && <FilePanelController filePanel={UploadOnlyFilePanel} />}
      <SuggestionMenuController
        triggerCharacter="/"
        shouldOpen={(state) => !state.selection.$from.parent.type.isInGroup("tableContent")}
        getItems={async (query) =>
          filterSuggestionItems([...filterSlashItems(getDefaultReactSlashMenuItems(editor), features), ...(extras?.slashItems(editor as never) ?? [])], query)
        }
      />
      <ShiftedSideMenu
        sideMenu={(props) => (
          <SideMenu
            {...props}
            dragHandleMenu={() => (
              <DragHandleMenu>
                <RemoveBlockItem>{dict.drag_handle.delete_menuitem}</RemoveBlockItem>
                {(features.textColor || features.backgroundColor) && <BlockColorsItem>{dict.drag_handle.colors_menuitem}</BlockColorsItem>}
                {features.tables && <TableRowHeaderItem>{dict.drag_handle.header_row_menuitem}</TableRowHeaderItem>}
                {features.tables && <TableColumnHeaderItem>{dict.drag_handle.header_column_menuitem}</TableColumnHeaderItem>}
              </DragHandleMenu>
            )}
          />
        )}
      />
    </>
  );
}
