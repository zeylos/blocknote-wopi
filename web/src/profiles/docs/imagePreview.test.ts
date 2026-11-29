// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachImagePreview } from "./imagePreview";
import { MISSING_IMAGE } from "./missing";

const labels = { open: "Open the image in a larger view", close: "Close", dialog: "Image preview" };

let host: HTMLElement;
let caption = "";
let detach: (() => void) | null = null;

function makePicture(options: { src?: string; width?: number; height?: number; loaded?: boolean; shownWidth?: number; shownHeight?: number } = {}) {
  const wrapper = document.createElement("div");
  wrapper.className = "bn-visual-media-wrapper";
  const picture = document.createElement("img");
  picture.setAttribute("src", options.src ?? "blob:http://localhost/one");
  const loaded = options.loaded ?? true;
  Object.defineProperty(picture, "complete", { value: loaded, configurable: true });
  Object.defineProperty(picture, "naturalWidth", { value: loaded ? (options.width ?? 800) : 0, configurable: true });
  Object.defineProperty(picture, "naturalHeight", { value: loaded ? (options.height ?? 600) : 0, configurable: true });
  Object.defineProperty(picture, "clientWidth", { value: options.shownWidth ?? 0, configurable: true });
  Object.defineProperty(picture, "clientHeight", { value: options.shownHeight ?? 0, configurable: true });
  wrapper.appendChild(picture);
  const handle = document.createElement("div");
  handle.className = "bn-resize-handle";
  wrapper.appendChild(handle);
  const block = document.createElement("figure");
  const text = document.createElement("figcaption");
  text.className = "bn-file-caption";
  block.append(wrapper, text);
  host.appendChild(block);
  detach = attachImagePreview({ picture, block, labels, caption: () => caption });
  return { wrapper, picture, handle, text, button: wrapper.querySelector<HTMLButtonElement>(".bn-image-preview-open")! };
}

const overlay = () => document.querySelector<HTMLElement>(".bn-image-preview");
const clickOn = (target: HTMLElement, detail = 1) => {
  target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
};
const press = (target: Element, detail: number, init: MouseEventInit = {}) => {
  const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail, ...init });
  target.dispatchEvent(event);
  return event;
};
const doublePress = (first: Element, second: Element = first) => {
  press(first, 1);
  return press(second, 2);
};
const key = (name: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event;
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  caption = "";
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => (callback(0), 0));
});
afterEach(() => {
  detach?.();
  detach = null;
  overlay()?.remove();
  host.remove();
  document.body.removeAttribute("style");
  vi.unstubAllGlobals();
});

describe("the button", () => {
  it("shows for a loaded image, with an accessible name and an icon", () => {
    const { button } = makePicture();
    expect(button.hidden).toBe(false);
    expect(button.getAttribute("aria-label")).toBe(labels.open);
    expect(button.querySelector("svg")).not.toBeNull();
  });

  it("is hidden for a missing image and for an image that did not load", () => {
    expect(makePicture({ src: MISSING_IMAGE }).button.hidden).toBe(true);
    expect(makePicture({ loaded: false }).button.hidden).toBe(true);
  });

  it("is hidden for each address that is not a blob address", () => {
    for (const src of ["data:image/png;base64,AAAA", "https://example.test/a.png", "asset:" + "a".repeat(32), "javascript:0"]) {
      expect(makePicture({ src }).button.hidden).toBe(true);
    }
  });

  it("is hidden when the shown image is smaller than 64 px, and the double click still opens", () => {
    const { picture, button } = makePicture({ shownWidth: 63, shownHeight: 200 });
    expect(button.hidden).toBe(true);
    expect(makePicture({ shownWidth: 200, shownHeight: 63 }).button.hidden).toBe(true);
    expect(makePicture({ shownWidth: 64, shownHeight: 64 }).button.hidden).toBe(false);
    doublePress(picture);
    expect(overlay()).not.toBeNull();
  });

  it("measures again when the size changes, and stops at detach", () => {
    const observers: { callback: () => void; disconnect: ReturnType<typeof vi.fn> }[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        callback: () => void;
        disconnect = vi.fn();
        observe = vi.fn();
        constructor(callback: () => void) {
          this.callback = callback;
          observers.push(this);
        }
      },
    );
    const { picture, button } = makePicture({ shownWidth: 300, shownHeight: 200 });
    expect(button.hidden).toBe(false);
    Object.defineProperty(picture, "clientWidth", { value: 30, configurable: true });
    observers[0]!.callback();
    expect(button.hidden).toBe(true);
    detach!();
    detach = null;
    expect(observers[0]!.disconnect).toHaveBeenCalled();
  });

  it("shows when the image loads, and hides when the image turns missing", () => {
    const { picture, button } = makePicture({ loaded: false });
    Object.defineProperty(picture, "complete", { value: true, configurable: true });
    Object.defineProperty(picture, "naturalWidth", { value: 10, configurable: true });
    Object.defineProperty(picture, "naturalHeight", { value: 10, configurable: true });
    picture.dispatchEvent(new Event("load"));
    expect(button.hidden).toBe(false);
    picture.setAttribute("data-missing", "true");
    return Promise.resolve().then(() => expect(button.hidden).toBe(true));
  });
});

describe("open", () => {
  it("opens with the button and shows a dialog with the address of the image", () => {
    const { button } = makePicture();
    button.click();
    const dialog = overlay()!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe(labels.dialog);
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe("blob:http://localhost/one");
    expect(document.activeElement).toBe(dialog.querySelector(".bn-image-preview-close"));
  });

  it("opens with a double press on the image and keeps the press from the editor", () => {
    const { picture } = makePicture();
    const second = doublePress(picture);
    expect(overlay()).not.toBeNull();
    expect(second.defaultPrevented).toBe(true);
  });

  it("opens when the second press lands on the caption, after a first click that scrolled the block", () => {
    const { picture, text } = makePicture();
    doublePress(picture, text);
    expect(overlay()).not.toBeNull();
  });

  it("does not open for one press, a first press that is not on the image, a press on a handle or the button, or another mouse button", () => {
    const { picture, handle, text, button } = makePicture();
    const single = press(picture, 1);
    expect(single.defaultPrevented).toBe(false);
    doublePress(text, picture);
    doublePress(picture, handle);
    doublePress(handle, picture);
    doublePress(picture, button);
    press(picture, 1);
    press(picture, 2, { button: 2 });
    press(picture, 3);
    expect(overlay()).toBeNull();
  });

  it("does not open when the first press is old", () => {
    const { picture } = makePicture();
    const first = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 });
    picture.dispatchEvent(first);
    const late = new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 2 });
    Object.defineProperty(late, "timeStamp", { value: first.timeStamp + 5000 });
    picture.dispatchEvent(late);
    expect(overlay()).toBeNull();
  });

  it("does not open for a missing image or an image that did not load", () => {
    doublePress(makePicture({ src: MISSING_IMAGE }).picture);
    doublePress(makePicture({ loaded: false }).picture);
    expect(overlay()).toBeNull();
  });

  it("shows the caption only when it is not empty", () => {
    const { button } = makePicture();
    button.click();
    expect(document.querySelector(".bn-image-preview-caption")).toBeNull();
    key("Escape");
    caption = "A red square";
    button.click();
    expect(document.querySelector(".bn-image-preview-caption")!.textContent).toBe("A red square");
  });

  it("keeps one preview at a time", () => {
    const first = makePicture();
    const second = makePicture();
    first.button.click();
    second.button.click();
    expect(document.querySelectorAll(".bn-image-preview")).toHaveLength(1);
  });

  it("makes the page behind inert and restores it", () => {
    const { button } = makePicture();
    button.click();
    expect(host.hasAttribute("inert")).toBe(true);
    expect(overlay()!.hasAttribute("inert")).toBe(false);
    key("Escape");
    expect(host.hasAttribute("inert")).toBe(false);
  });

  it("starts no request", () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const { button } = makePicture();
    button.click();
    key("Escape");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("close", () => {
  it("closes with Escape and gives the focus back to the button", () => {
    const { button } = makePicture();
    button.focus();
    button.click();
    const event = key("Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(overlay()).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it("closes with a click on the background, not with a click on the image", () => {
    const { button } = makePicture();
    button.click();
    overlay()!.querySelector("img")!.click();
    expect(overlay()).not.toBeNull();
    clickOn(overlay()!.querySelector<HTMLElement>(".bn-image-preview-stage")!);
    expect(overlay()).toBeNull();
    button.click();
    clickOn(overlay()!);
    expect(overlay()).toBeNull();
  });

  it("does not close with a double click on the button, nor with a press that starts on the image", () => {
    const { button } = makePicture();
    button.click();
    const stage = overlay()!.querySelector<HTMLElement>(".bn-image-preview-stage")!;
    clickOn(stage, 2);
    expect(overlay()).not.toBeNull();
    stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(overlay()).not.toBeNull();
    overlay()!.querySelector("img")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    stage.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(overlay()).not.toBeNull();
  });

  it("refuses a file that is dropped on the overlay", () => {
    makePicture().button.click();
    for (const type of ["dragover", "drop"]) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      overlay()!.querySelector("img")!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it("closes with the close button", () => {
    makePicture().button.click();
    const close = overlay()!.querySelector<HTMLButtonElement>(".bn-image-preview-close")!;
    expect(close.getAttribute("aria-label")).toBe("Close");
    close.click();
    expect(overlay()).toBeNull();
  });

  it("gives the focus back to the element that had it before a double click", () => {
    const field = document.createElement("div");
    field.tabIndex = 0;
    host.appendChild(field);
    const { picture } = makePicture();
    field.focus();
    doublePress(picture);
    expect(document.activeElement).not.toBe(field);
    key("Escape");
    expect(document.activeElement).toBe(field);
  });

  it("gives the focus to the button when nothing had it", () => {
    const { picture, button } = makePicture();
    doublePress(picture);
    key("Escape");
    expect(document.activeElement).toBe(button);
  });
});

describe("keyboard", () => {
  it("keeps Tab in the dialog and stops each key before the page", () => {
    makePicture().button.click();
    const close = overlay()!.querySelector<HTMLButtonElement>(".bn-image-preview-close")!;
    const seen = vi.fn();
    host.addEventListener("keydown", seen);
    expect(key("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(key("Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    key("a");
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    expect(seen).not.toHaveBeenCalled();
  });

  it("pulls the focus back when it leaves the dialog", () => {
    makePicture().button.click();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(overlay()!.querySelector(".bn-image-preview-close"));
    outside.remove();
  });
});

describe("zoom", () => {
  const sized = (stage: HTMLElement, width: number, height: number) => {
    Object.defineProperty(stage, "clientWidth", { value: width, configurable: true });
    Object.defineProperty(stage, "clientHeight", { value: height, configurable: true });
    window.dispatchEvent(new Event("resize"));
  };

  it("switches between fit and 100 % when the natural size is larger than the window", () => {
    makePicture({ width: 2000, height: 1000 }).button.click();
    const dialog = overlay()!;
    const stage = dialog.querySelector<HTMLElement>(".bn-image-preview-stage")!;
    sized(stage, 800, 600);
    expect(dialog.dataset.zoom).toBe("fit");
    expect(dialog.hasAttribute("data-zoomable")).toBe(true);
    dialog.querySelector("img")!.click();
    expect(dialog.dataset.zoom).toBe("full");
    expect(stage.tabIndex).toBe(0);
    dialog.querySelector("img")!.click();
    expect(dialog.dataset.zoom).toBe("fit");
  });

  it("does nothing when the natural size fits", () => {
    makePicture({ width: 100, height: 100 }).button.click();
    const dialog = overlay()!;
    sized(dialog.querySelector<HTMLElement>(".bn-image-preview-stage")!, 800, 600);
    expect(dialog.hasAttribute("data-zoomable")).toBe(false);
    dialog.querySelector("img")!.click();
    expect(dialog.dataset.zoom).toBe("fit");
  });
});

describe("cleanup", () => {
  it("closes an open preview and removes the button and the listeners at detach", () => {
    const { picture, button } = makePicture();
    button.click();
    detach!();
    detach = null;
    expect(overlay()).toBeNull();
    expect(button.isConnected).toBe(false);
    expect(host.hasAttribute("inert")).toBe(false);
    doublePress(picture);
    expect(overlay()).toBeNull();
    const seen = vi.fn();
    host.addEventListener("keydown", seen);
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("does not close the preview of another image at detach", () => {
    const first = makePicture();
    const firstDetach = detach!;
    const second = makePicture();
    second.button.click();
    firstDetach();
    expect(overlay()).not.toBeNull();
    expect(first.button.isConnected).toBe(false);
  });
});
