import "./preview.css";

interface PreviewLabels {
  open: string;
  close: string;
  dialog: string;
}

interface PreviewTarget {
  picture: HTMLImageElement;
  /** The element of the whole block, with the caption. Two presses in it open the preview. */
  block: HTMLElement;
  labels: PreviewLabels;
  caption(): string;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const EXPAND_PATH = "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5";
const CLOSE_PATH = "M6 6l12 12M18 6L6 18";

function icon(path: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(name, value);
  const shape = document.createElementNS(SVG_NAMESPACE, "path");
  shape.setAttribute("d", path);
  svg.appendChild(shape);
  return svg;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  made.className = className;
  return made;
}

interface Open {
  owner: object;
  close(): void;
}

let current: Open | null = null;

const MIN_BUTTON_SIDE = 64;
// The second press of a double click comes within this time of the first. A system setting can make it longer than the usual 500 ms.
const DOUBLE_PRESS_MS = 1000;
const NOT_A_PICTURE = ".bn-resize-handle, .bn-image-preview-open";

function isShown(picture: HTMLImageElement): boolean {
  if (!picture.getAttribute("src")?.startsWith("blob:") || picture.hasAttribute("data-missing")) return false;
  return picture.complete && picture.naturalWidth > 0 && picture.naturalHeight > 0;
}

// A size of 0 means that the image has no layout yet: the button stays.
function isTooSmall(picture: HTMLImageElement): boolean {
  const { clientWidth: width, clientHeight: height } = picture;
  return (width > 0 && width < MIN_BUTTON_SIDE) || (height > 0 && height < MIN_BUTTON_SIDE);
}

function openPreview(owner: object, target: PreviewTarget, trigger: HTMLElement, fromButton: boolean): void {
  current?.close();
  const { picture, labels } = target;
  const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const overlay = make("div", "bn-image-preview");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", labels.dialog);
  const stage = make("div", "bn-image-preview-stage");
  const image = make("img", "bn-image-preview-image");
  image.src = picture.currentSrc || picture.src;
  image.alt = picture.alt;
  image.draggable = false;
  stage.appendChild(image);
  const close = make("button", "bn-image-preview-close");
  close.type = "button";
  close.setAttribute("aria-label", labels.close);
  close.appendChild(icon(CLOSE_PATH));
  overlay.append(stage, close);
  const caption = target.caption();
  if (caption) {
    const text = make("p", "bn-image-preview-caption");
    text.textContent = caption;
    overlay.appendChild(text);
  }

  const zoomable = () => {
    const style = getComputedStyle(stage);
    const across = (a: string, b: string) => (parseFloat(a) || 0) + (parseFloat(b) || 0);
    return picture.naturalWidth > stage.clientWidth - across(style.paddingLeft, style.paddingRight) || picture.naturalHeight > stage.clientHeight - across(style.paddingTop, style.paddingBottom);
  };
  const refresh = () => {
    const full = overlay.dataset.zoom === "full";
    if (!full) overlay.toggleAttribute("data-zoomable", zoomable());
    stage.tabIndex = full ? 0 : -1;
  };
  overlay.dataset.zoom = "fit";
  image.addEventListener("click", (event) => {
    event.stopPropagation();
    if (overlay.dataset.zoom === "full") overlay.dataset.zoom = "fit";
    else if (zoomable()) overlay.dataset.zoom = "full";
    refresh();
  });
  // A double click on the button and a drag from the image must not close the preview.
  let downOnBackground = false;
  overlay.addEventListener("pointerdown", (event) => {
    downOnBackground = event.target === overlay || event.target === stage;
  });
  overlay.addEventListener("click", (event) => {
    const onBackground = event.target === overlay || event.target === stage;
    if (onBackground && downOnBackground && event.detail <= 1) closeNow();
    downOnBackground = false;
  });
  const refuseDrop = (event: Event) => event.preventDefault();
  overlay.addEventListener("dragover", refuseDrop);
  overlay.addEventListener("drop", refuseDrop);
  close.addEventListener("click", () => closeNow());

  const onKey = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      closeNow();
    } else if (event.key === "Tab") {
      event.preventDefault();
      const stops: HTMLElement[] = [close, ...(stage.tabIndex === 0 ? [stage] : [])];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      stops[(at + (event.shiftKey ? stops.length - 1 : 1)) % stops.length]!.focus();
    }
  };
  const onFocus = (event: FocusEvent) => {
    if (!overlay.contains(event.target as Node)) close.focus();
  };
  const onResize = () => refresh();
  // Keys must not reach the editor: this listener runs first and stops each key event.
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("keyup", stopEvent, true);
  document.addEventListener("keypress", stopEvent, true);
  document.addEventListener("focusin", onFocus);
  window.addEventListener("resize", onResize);

  const inerted = Array.from(document.body.children).filter((node): node is HTMLElement => node instanceof HTMLElement && !node.hasAttribute("inert"));
  for (const node of inerted) node.setAttribute("inert", "");
  document.body.appendChild(overlay);
  close.focus();
  refresh();
  requestAnimationFrame(() => overlay.setAttribute("data-open", "true"));

  let done = false;
  function closeNow() {
    if (done) return;
    done = true;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("keyup", stopEvent, true);
    document.removeEventListener("keypress", stopEvent, true);
    document.removeEventListener("focusin", onFocus);
    window.removeEventListener("resize", onResize);
    overlay.remove();
    for (const node of inerted) node.removeAttribute("inert");
    if (current?.owner === owner) current = null;
    const back = !fromButton && before && before !== document.body && before.isConnected ? before : trigger;
    if (back.isConnected) back.focus({ preventScroll: true });
  }
  current = { owner, close: closeNow };
}

function stopEvent(event: Event) {
  event.stopPropagation();
}

/**
 * Adds the expand button and the double press to an image of the editor. The preview is an overlay of the page: it reads the `blob:`
 * address that the picture holds, and it never touches the document. The result removes the button and the listeners.
 */
export function attachImagePreview(target: PreviewTarget): () => void {
  const { picture, labels, block } = target;
  const host = picture.parentElement;
  const owner = {};
  const button = make("button", "bn-image-preview-open");
  button.type = "button";
  button.hidden = true;
  button.setAttribute("aria-label", labels.open);
  button.title = labels.open;
  button.appendChild(icon(EXPAND_PATH));
  host?.appendChild(button);

  const sync = () => {
    button.hidden = !isShown(picture) || isTooSmall(picture);
  };
  const open = (fromButton: boolean) => {
    if (isShown(picture)) openPreview(owner, target, button, fromButton);
  };
  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    open(true);
  };
  // The first click can scroll the block, so the second press can land on the caption. The gesture is decided at the presses, not at `dblclick`.
  let firstOnPicture = -Infinity;
  const onPress = (event: MouseEvent) => {
    if (event.button !== 0) return;
    if (!(event.target instanceof Element) || event.target.closest(NOT_A_PICTURE)) {
      firstOnPicture = -Infinity;
      return;
    }
    if (event.detail === 1) firstOnPicture = event.target === picture ? event.timeStamp : -Infinity;
    else if (event.detail === 2 && event.timeStamp - firstOnPicture <= DOUBLE_PRESS_MS) {
      firstOnPicture = -Infinity;
      event.preventDefault();
      open(false);
    }
  };
  // A button of the page must not move the selection of the editor.
  const onDown = (event: MouseEvent) => event.preventDefault();
  const observer = new MutationObserver(sync);
  observer.observe(picture, { attributes: true, attributeFilter: ["src", "data-missing"] });
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
  sizes?.observe(picture);
  picture.addEventListener("load", sync);
  picture.addEventListener("error", sync);
  block.addEventListener("mousedown", onPress);
  button.addEventListener("mousedown", onDown);
  button.addEventListener("click", onClick);
  button.addEventListener("dblclick", stopEvent);
  sync();

  return () => {
    observer.disconnect();
    sizes?.disconnect();
    picture.removeEventListener("load", sync);
    picture.removeEventListener("error", sync);
    block.removeEventListener("mousedown", onPress);
    button.removeEventListener("mousedown", onDown);
    button.removeEventListener("click", onClick);
    button.removeEventListener("dblclick", stopEvent);
    if (current?.owner === owner) current.close();
    button.remove();
  };
}
