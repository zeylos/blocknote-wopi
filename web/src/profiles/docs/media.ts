import { createBlockConfig, createBlockSpec, defaultProps } from "@blocknote/core";
import { FilePanelExtension } from "@blocknote/core/extensions";
import { mediaLabelsOf, type MediaDictionary } from "./dictionary";
import { assetIdOfUrl, displayName, mediaHostOf, type MediaHost, type MediaLoad } from "./mediaHost";
import { COLOURS } from "./shape";
import "./media.css";

type Kind = "video" | "audio" | "file";

const ICONS: Record<Kind, string> = {
  video: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M3 4h18v16H3V4zm2 2v12h14V6H5zm4 2l7 4-7 4V8z"/></svg>',
  audio: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M2 16h3.9l5.3 4.3c.1.1.2.1.3.1.3 0 .5-.2.5-.5V4c0-.1 0-.2-.1-.3-.2-.2-.5-.3-.7-.1L5.9 8H2c-.6 0-1 .4-1 1v6c0 .6.4 1 1 1zm21-4c0 3.3-1.4 6.2-3.7 8.3l-1.4-1.4c1.9-1.7 3.1-4.1 3.1-6.9s-1.2-5.2-3.1-6.8l1.4-1.4C21.6 5.8 23 8.7 23 12z"/></svg>',
  file: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M3 8l6-6h11c.6 0 1 .5 1 1v18c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1V8zm7-4v5H5v11h14V4h-9z"/></svg>',
};

const ACCEPT: Record<Kind, string[]> = { video: ["video/*"], audio: ["audio/*"], file: ["*/*"] };

const named = { name: { default: "" as string }, url: { default: "" as string }, caption: { default: "" as string } };

const configs = {
  video: createBlockConfig(
    () =>
      ({
        type: "video" as const,
        propSchema: {
          textAlignment: defaultProps.textAlignment,
          backgroundColor: defaultProps.backgroundColor,
          ...named,
          showPreview: { default: true as boolean },
          previewWidth: { default: undefined, type: "number" as const },
        },
        content: "none" as const,
      }) as const,
  ),
  audio: createBlockConfig(
    () =>
      ({
        type: "audio" as const,
        propSchema: { backgroundColor: defaultProps.backgroundColor, ...named, showPreview: { default: true as boolean } },
        content: "none" as const,
      }) as const,
  ),
  file: createBlockConfig(
    () =>
      ({
        type: "file" as const,
        propSchema: { backgroundColor: defaultProps.backgroundColor, ...named },
        content: "none" as const,
      }) as const,
  ),
};

interface MediaProps {
  name: string;
  url: string;
  caption: string;
  showPreview?: boolean;
  previewWidth?: number;
}

interface MediaBlock {
  id: string;
  type: string;
  props: MediaProps;
}

interface Editor {
  isEditable: boolean;
  dictionary: unknown;
  getExtension(extension: unknown): { showMenu(id: string): void } | undefined;
  onUploadStart(callback: (id?: string) => void): () => void;
  onUploadEnd(callback: (id?: string) => void): () => void;
}

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] => {
  const made = document.createElement(tag);
  if (className) made.className = className;
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  return made;
};

// These events of a control still belong to the editor.
const EDITOR_EVENTS = new Set(["dragenter", "dragover", "dragleave", "drop", "copy", "cut", "paste"]);

type State = "idle" | "loading" | "playing" | "error";

/**
 * The render of a video, an audio, or a file block. It makes no request: a click on "Play" or "Download" loads the asset, except for
 * a media address that the page holds already (an upload of this page), which shows the player at once. Each address that is not
 * `asset:<id>` shows the error state.
 */
function render(kind: Kind, block: MediaBlock, editorLike: unknown) {
  const editor = editorLike as Editor;
  const labels: MediaDictionary = mediaLabelsOf(editor);
  const host: MediaHost | undefined = mediaHostOf(editor);
  const { url } = block.props;
  const id = assetIdOfUrl(url);
  const root = element("div", "bn-media-block", { "data-kind": kind });
  const body = element("div", "bn-media-body");
  const cleanups: (() => void)[] = [];
  let player: HTMLMediaElement | null = null;
  let release: (() => void) | null = null;
  let state: State = "idle";
  let destroyed = false;

  const stopPlayer = () => {
    release?.();
    release = null;
    if (!player) return;
    player.pause();
    player.removeAttribute("src");
    player.load();
    player = null;
  };

  const button = (label: string, run: () => void, className = "bn-media-button"): HTMLButtonElement => {
    const made = element("button", className, { type: "button" });
    made.textContent = label;
    made.addEventListener("mousedown", (event) => event.preventDefault());
    made.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    });
    return made;
  };

  const nameLine = (): HTMLElement => {
    const line = element("div", "bn-media-name-line");
    const icon = element("span", "bn-media-icon", { "aria-hidden": "true" });
    icon.innerHTML = ICONS[kind];
    // The kind shows in the print only: a printed page has no icon that tells a video from a file.
    const label = element("span", "bn-media-kind");
    label.textContent = labels[kind];
    const name = element("span", "bn-media-name", { dir: "auto" });
    name.textContent = displayName(block.props.name) || labels[kind];
    name.style.unicodeBidi = "isolate";
    line.append(icon, label, name);
    return line;
  };

  const caption = (): HTMLElement | null => {
    if (!block.props.caption) return null;
    const made = element("p", "bn-media-caption", { dir: "auto" });
    made.textContent = displayName(block.props.caption);
    return made;
  };

  const download = () => void host?.download(url, block.props.name);

  const mount = (next: State, parts: (HTMLElement | null)[]) => {
    state = next;
    root.setAttribute("data-state", next);
    body.replaceChildren(...parts.filter((part): part is HTMLElement => part !== null));
  };

  const showError = () => {
    stopPlayer();
    const text = element("p", "bn-media-error", { role: "status" });
    text.textContent = kind === "video" ? labels.cannotPlayVideo : kind === "audio" ? labels.cannotPlayAudio : labels.cannotShowFile;
    const actions = element("div", "bn-media-actions");
    if (host && id !== null) actions.append(button(labels.download, download));
    mount("error", [nameLine(), text, actions, caption()]);
  };

  const showPlayer = (found: MediaLoad) => {
    stopPlayer();
    const media = element(kind === "audio" ? "audio" : "video", "bn-media-player", { preload: "metadata" });
    media.controls = true;
    media.contentEditable = "false";
    media.draggable = false;
    if (kind === "video" && block.props.previewWidth) media.style.width = `${block.props.previewWidth}px`;
    media.addEventListener("error", showError);
    media.addEventListener("play", () => {
      release ??= host?.hold(url) ?? null;
    });
    for (const end of ["pause", "ended"]) {
      media.addEventListener(end, () => {
        release?.();
        release = null;
      });
    }
    media.src = found.address;
    player = media;
    mount("playing", [nameLine(), media, caption()]);
  };

  const showIdle = () => {
    stopPlayer();
    const actions = element("div", "bn-media-actions");
    if (kind !== "file" && host) actions.append(button(labels.play, play));
    if (host) actions.append(button(labels.download, download));
    mount("idle", [nameLine(), actions, caption()]);
  };

  const play = () => {
    if (!host || state === "loading") return;
    mount("loading", [nameLine(), Object.assign(element("p", "bn-media-status", { role: "status" }), { textContent: labels.loading })]);
    void host.load(url).then((found) => {
      if (destroyed) return;
      if (found === "aborted") showIdle();
      else if (found) showPlayer(found);
      else showError();
    });
  };

  if (url === "") {
    const add = element("div", "bn-add-file-button");
    const icon = element("div", "bn-add-file-button-icon");
    icon.innerHTML = ICONS[kind];
    const text = element("p", "bn-add-file-button-text");
    const texts = (editor.dictionary as { file_blocks?: { add_button_text?: Record<string, string> } }).file_blocks?.add_button_text ?? {};
    text.textContent = texts[kind] ?? texts["file"] ?? "";
    add.append(icon, text);
    add.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    add.addEventListener("click", () => {
      if (editor.isEditable) editor.getExtension(FilePanelExtension)?.showMenu(block.id);
    });
    mount("idle", [add]);
    const loading = element("div", "bn-file-loading-preview");
    loading.textContent = labels.loading;
    cleanups.push(
      editor.onUploadStart((started) => {
        if (started === block.id) body.replaceChildren(loading);
      }),
      editor.onUploadEnd((ended) => {
        if (ended === block.id) body.replaceChildren(add);
      }),
    );
  } else if (id === null) {
    showError();
  } else {
    const held = kind !== "file" && block.props.showPreview !== false ? host?.peek(url) : null;
    if (held) showPlayer(held);
    else showIdle();
    if (host) {
      cleanups.push(
        host.onEvicted((gone) => {
          if (gone === id && state === "playing") showIdle();
        }),
        host.onRestored((back) => {
          if (back === id && state === "error") showIdle();
        }),
      );
    }
  }

  root.append(body);
  return {
    dom: root,
    ignoreMutation: (mutation: { type: string }) => mutation.type !== "selection",
    stopEvent: (event: Event) => root.contains(event.target as Node) && (event.target as HTMLElement).closest("button, video, audio") !== null && !EDITOR_EVENTS.has(event.type),
    destroy: () => {
      destroyed = true;
      stopPlayer();
      for (const stop of cleanups) stop();
    },
  };
}

const oneOf = (value: string | null): string | undefined => COLOURS.find((item) => item === value);

/** Reads the HTML of a copy: the element of the kind, alone or inside a figure. The address is the attribute text, never a resolved address. */
function parseElement(kind: Kind, selector: string, urlAttribute: string) {
  return (el: HTMLElement) => {
    const own = kind === "file" && el.matches(selector);
    const alone = !own && el.matches(selector);
    if (alone && el.closest("figure")) return undefined;
    const target = own || alone ? el : el.tagName === "FIGURE" ? el.querySelector(selector) : null;
    if (!target) return undefined;
    const props: Record<string, unknown> = { url: target.getAttribute(urlAttribute) ?? "", name: target.getAttribute("data-name") ?? "" };
    const text = own ? el.getAttribute("data-caption") : alone ? null : el.querySelector("figcaption")?.textContent;
    if (text) props["caption"] = text;
    const colour = oneOf(el.getAttribute("data-background-color"));
    if (colour) props["backgroundColor"] = colour;
    const width = Number(target.getAttribute("width"));
    if (kind === "video" && Number.isFinite(width) && width > 0) props["previewWidth"] = width;
    return props;
  };
}

/**
 * The HTML of a copy. The address comes from the props of the block, never from the element. A video or audio element gets a `src` for an
 * `asset:<id>` address only: any other address would make the browser load it at once. A file block is a div that shows
 * its name as text, so a paste into a mail or a word processor shows the name. The address is in a data attribute, never in a `src` or an `href`.
 */
function externalHtml(kind: Kind, tag: string) {
  return (block: MediaBlock) => {
    if (kind === "file") return { dom: externalFile(block) };
    const made = element(tag as "video" | "audio");
    if (block.props.url !== "") {
      if (assetIdOfUrl(block.props.url) !== null) made.setAttribute("src", block.props.url);
      made.setAttribute("data-name", block.props.name);
      if (kind === "video" && block.props.previewWidth) made.setAttribute("width", String(block.props.previewWidth));
    }
    if (block.props.url === "" || !block.props.caption) return { dom: made };
    const figure = element("figure");
    const text = element("figcaption");
    text.textContent = block.props.caption;
    figure.append(made, text);
    return { dom: figure };
  };
}

function externalFile(block: MediaBlock): HTMLElement {
  const holder = element("div");
  if (block.props.url !== "") {
    holder.setAttribute("data-file-block", "");
    holder.setAttribute("data-url", block.props.url);
    holder.setAttribute("data-name", block.props.name);
  }
  holder.textContent = block.props.name;
  if (block.props.caption) {
    holder.setAttribute("data-caption", block.props.caption);
    holder.append(element("br"), document.createTextNode(block.props.caption));
  }
  return holder;
}

const TAGS: Record<Kind, string> = { video: "video", audio: "audio", file: "div" };

/** Our own video, audio, and file blocks. They have the type names and the props of BlockNote, and a render that makes no request. */
export const createVideoSpec = () =>
  createBlockSpec(configs.video, {
    meta: { fileBlockAccept: ACCEPT.video },
    render: (block: unknown, editor: unknown) => render("video", block as MediaBlock, editor),
    toExternalHTML: (block: unknown) => externalHtml("video", TAGS.video)(block as MediaBlock),
    parse: parseElement("video", "video", "src"),
    runsBefore: ["file"],
  })();

export const createAudioSpec = () =>
  createBlockSpec(configs.audio, {
    meta: { fileBlockAccept: ACCEPT.audio },
    render: (block: unknown, editor: unknown) => render("audio", block as MediaBlock, editor),
    toExternalHTML: (block: unknown) => externalHtml("audio", TAGS.audio)(block as MediaBlock),
    parse: parseElement("audio", "audio", "src"),
    runsBefore: ["file"],
  })();

export const createFileSpec = () =>
  createBlockSpec(configs.file, {
    meta: { fileBlockAccept: ACCEPT.file },
    render: (block: unknown, editor: unknown) => render("file", block as MediaBlock, editor),
    toExternalHTML: (block: unknown) => externalHtml("file", TAGS.file)(block as MediaBlock),
    parse: parseElement("file", "div[data-file-block]", "data-url"),
  })();
