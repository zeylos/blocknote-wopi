// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownProfile } from "../profiles/markdown";
import { txtProfile } from "../profiles/txt";
import { FeatureMenus } from "./menus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sideState = vi.hoisted(() => ({ value: undefined as { block: { type: string; props: { level?: number } } } | undefined }));

vi.mock("@blocknote/react", async (original) => {
  const marker = (name: string) => () => <i data-menu={name} />;
  const sideMenu = ({ floatingUIOptions }: { floatingUIOptions?: { elementProps?: { style?: object } } }) => (
    <i data-menu="side" data-style={JSON.stringify(floatingUIOptions?.elementProps?.style)} />
  );
  return {
    ...(await original<object>()),
    useBlockNoteEditor: () => ({ dictionary: { drag_handle: {} } }),
    FormattingToolbarController: marker("formatting"),
    LinkToolbarController: marker("link"),
    SuggestionMenuController: marker("slash"),
    SideMenuController: sideMenu,
    useExtensionState: (_ext: unknown, opts: { selector: (state: unknown) => unknown }) => opts.selector(sideState.value),
  };
});

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  sideState.value = undefined;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const menusOf = () => [...host.querySelectorAll("[data-menu]")].map((el) => el.getAttribute("data-menu"));

describe("FeatureMenus", () => {
  it("mounts the four menus for the Markdown profile", () => {
    act(() => root.render(<FeatureMenus features={markdownProfile.features} editable />));
    expect(menusOf()).toEqual(["formatting", "link", "slash", "side"]);
  });

  it("mounts no menu for the txt profile", () => {
    act(() => root.render(<FeatureMenus features={txtProfile.features} editable />));
    expect(menusOf()).toEqual([]);
  });

  it("mounts no menu for a read-only editor", () => {
    act(() => root.render(<FeatureMenus features={markdownProfile.features} editable={false} />));
    expect(menusOf()).toEqual([]);
  });

  const marginTopOf = (value: typeof sideState.value) => {
    sideState.value = value;
    act(() => root.render(<FeatureMenus features={markdownProfile.features} editable />));
    return JSON.parse(host.querySelector("[data-menu='side']")!.getAttribute("data-style")!).marginTop;
  };

  it("gives the side menu a top margin for a heading of level 4", () => {
    expect(marginTopOf({ block: { type: "heading", props: { level: 4 } } })).toBe(15);
  });

  it("gives the side menu no top margin for a heading of level 2", () => {
    expect(marginTopOf({ block: { type: "heading", props: { level: 2 } } })).toBeUndefined();
  });

  it("gives the side menu no top margin for a paragraph", () => {
    expect(marginTopOf({ block: { type: "paragraph", props: {} } })).toBeUndefined();
  });

  it("gives the side menu no top margin when the extension state is undefined", () => {
    expect(marginTopOf(undefined)).toBeUndefined();
  });
});
