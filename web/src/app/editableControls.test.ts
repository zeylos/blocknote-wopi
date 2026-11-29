// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { syncEditableControls } from "./editableControls";

function editorDom(): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = `
    <div class="bn-block-content" data-content-type="checkListItem"><input type="checkbox" id="task"></div>
    <div class="bn-block-content" data-content-type="codeBlock"><select id="language"><option>text</option></select></div>
    <div class="bn-block-content" data-content-type="paragraph"><input type="checkbox" id="other"></div>
    <button class="bn-callout-emoji" aria-disabled="false"></button>`;
  return root;
}

describe("the controls of the block views", () => {
  it("follow the editable state in both directions and leave other controls alone", () => {
    const root = editorDom();
    const get = (id: string) => root.querySelector<HTMLInputElement>(`#${id}`)!;
    syncEditableControls(root, false);
    expect(get("task").disabled).toBe(true);
    expect(get("language").disabled).toBe(true);
    expect(get("other").disabled).toBe(false);
    expect(root.querySelector(".bn-callout-emoji")!.getAttribute("aria-disabled")).toBe("true");
    syncEditableControls(root, true);
    expect(get("task").disabled).toBe(false);
    expect(get("language").disabled).toBe(false);
    expect(root.querySelector(".bn-callout-emoji")!.getAttribute("aria-disabled")).toBe("false");
  });
});
