// The link between the video, audio, and file blocks and the assets of the page. The blocks never import the app layer:
// the page puts a `MediaHost` on the `resolveFileUrl` function of the editor, and the blocks read it from there.

export const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A name for the screen: no bidi control character, so that the name cannot show a false extension. */
export const displayName = (name: string): string => name.replace(BIDI, "");

/** The id of an `asset:<id>` address, or null for any other text. */
export const assetIdOfUrl = (url: string): string | null => /^asset:([0-9a-f]{32})$/.exec(url)?.[1] ?? null;

export interface MediaLoad {
  address: string;
  type: string;
}

export interface MediaHost {
  /** The address that the page holds now, or null. It sends no request. */
  peek(url: string): MediaLoad | null;
  /** Loads the asset and gives its address, or null when it cannot play, or "aborted" when a newer load took its place. It never throws. */
  load(url: string): Promise<MediaLoad | null | "aborted">;
  /** Marks the address as playing. The returned function ends the mark. */
  hold(url: string): () => void;
  /** Gives the asset to the user as a download. It tells the user about a failure itself and never throws. */
  download(url: string, name: string): Promise<void>;
  /** Calls the listener with the id of an address that the page revoked. */
  onEvicted(listener: (id: string) => void): () => void;
  /** Calls the listener with the id of an asset that the page sent again to the server. */
  onRestored(listener: (id: string) => void): () => void;
}

type WithHost = { resolveFileUrl?: { media?: MediaHost } };

/** The host that the page put on the editor, or undefined for an editor with no session (the seed, the save, a view with no assets). */
export const mediaHostOf = (editor: unknown): MediaHost | undefined => (editor as WithHost).resolveFileUrl?.media;
