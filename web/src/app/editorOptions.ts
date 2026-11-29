import { en, fr } from "@blocknote/core/locales";
import type { Profile, ProfileFeatures } from "../profiles";
import type { MediaHost } from "../profiles/docs/mediaHost";
import { ImageUploadError, type AssetClient, type ImageNotice } from "./assets";
import { isPlainText, storesAssets } from "./features";
import { inputGuards } from "./guards";
import type { Locale } from "./i18n";

const dictionaries = { en, fr } as const;

const PLACEHOLDER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect width="240" height="120" fill="#f1f1f1" stroke="#c8c8c8"/><path d="M80 90l30-34 22 24 14-16 34 26z" fill="#c8c8c8"/><circle cx="96" cy="40" r="9" fill="#c8c8c8"/></svg>';

/** The address of the placeholder that every image block shows. It is a `data:` address, which the page policy permits. */
export const IMAGE_PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent(PLACEHOLDER_SVG)}`;

const imagePlaceholder = (): Promise<string> => Promise.resolve(IMAGE_PLACEHOLDER);

/** The id of the element that describes the editor of a plain text profile. */
export const TEXT_HELP_ID = "text-editor-help";

export { isPlainText };

type Notify = (notice: ImageNotice, detail?: string) => void;

/** What the video, audio, and file blocks need from the assets of the session. A failed download tells the user through `notify`. */
function mediaHostOf(assets: AssetClient, notify?: Notify): MediaHost {
  return {
    peek: (url) => assets.peekMedia(url),
    load: (url) => assets.media(url),
    hold: (url) => assets.holdMedia(url),
    download: async (url, name) => {
      try {
        await assets.download(url, name);
      } catch (error) {
        notify?.(error instanceof ImageUploadError ? error.notice : "download-failed", error instanceof ImageUploadError ? error.detail : undefined);
      }
    },
    onEvicted: (listener) => assets.onMediaEvicted(listener),
    onRestored: (listener) => assets.onRestored(listener),
  };
}

/**
 * The editor options that depend on the profile, for an editor that has no view (the seed and the save). The link extension
 * turns a typed address into a link, and the trailing block adds a block when a user clicks below the text: a plain text file stores neither.
 */
export function profileEditorOptions(profile: Profile, assets?: AssetClient, notify?: Notify): { schema: Profile["schema"]; disableExtensions: string[]; tables?: object; resolveFileUrl?: (url: string) => Promise<string> } {
  const disableExtensions: string[] = [];
  if (!profile.features.links) disableExtensions.push("link");
  if (isPlainText(profile.features)) disableExtensions.push("trailingNode");
  const options: ReturnType<typeof profileEditorOptions> = { schema: profile.schema, disableExtensions };
  if (profile.features.richTables) options.tables = { splitCells: true, cellBackgroundColor: true, cellTextColor: true, headers: true };
  // The editor must never ask the browser for the address that a document holds. A view with the images of the file loads them
  // with the bearer token. An editor with no session (the headless editor of the seed and the save) never loads an image.
  // The blocks of video, audio, and file read the host from this function, so an editor with no session offers them no download.
  if ("image" in profile.schema.blockSchema) {
    options.resolveFileUrl = assets && storesAssets(profile.features) ? Object.assign((url: string) => assets.resolve(url), { media: mediaHostOf(assets, notify) }) : imagePlaceholder;
  }
  return options;
}

/**
 * The options of each editor that a page shows, with its input guards and, for a plain text profile, the clipboard plugin.
 * Every view must take its options here, so that no view forgets a guard. `help` is true when the view has an element with the
 * id `TEXT_HELP_ID`: the description tells a keyboard user how to leave the editor, because Tab inserts a tab there.
 */
export function profileViewEditorOptions(profile: Profile, { help, assets, notify }: { help: boolean; assets?: AssetClient; notify?: Notify }) {
  const options: ReturnType<typeof profileEditorOptions> & { extensions: unknown[]; domAttributes?: object } = {
    ...profileEditorOptions(profile, assets, notify),
    extensions: [inputGuards(profile.features)],
  };
  if (help && isPlainText(profile.features)) options.domAttributes = { editor: { "aria-describedby": TEXT_HELP_ID } };
  return options;
}

/** The dictionary of the locale. A plain text editor shows no placeholder that suggests formatting. */
export function profileDictionary(profile: Profile, locale: Locale): (typeof dictionaries)[Locale] {
  const base = dictionaries[locale];
  const dictionary = profile.extras ? ({ ...base, ...profile.extras.dictionary(locale) } as typeof base) : base;
  if (!isPlainText(profile.features)) return dictionary;
  return { ...dictionary, placeholders: { ...dictionary.placeholders, default: "", emptyDocument: "" } };
}

/** The props of `BlockNoteView` that turn off each floating control that the profile does not offer. */
export function profileViewProps(features: ProfileFeatures): Record<string, boolean> {
  // The page shows its own file panel, with the upload tab only (`FeatureMenus`).
  const props: Record<string, boolean> = { filePanel: false };
  if (!features.menus) Object.assign(props, { emojiPicker: false, tableHandles: false, comments: false });
  return props;
}
