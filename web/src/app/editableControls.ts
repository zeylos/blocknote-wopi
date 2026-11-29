// BlockNote sets `disabled` on these controls only when a block view is made, so a change of the editable state must set it again.
const BLOCK_CONTROLS = '.bn-block-content[data-content-type="checkListItem"] input[type="checkbox"], .bn-block-content[data-content-type="codeBlock"] select';
const CALLOUT_BUTTONS = ".bn-callout-emoji";

/** Applies the editable state of the editor to the form controls and buttons that the block views made. */
export function syncEditableControls(root: HTMLElement, editable: boolean): void {
  for (const control of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(BLOCK_CONTROLS)) control.disabled = !editable;
  for (const button of root.querySelectorAll(CALLOUT_BUTTONS)) button.setAttribute("aria-disabled", String(!editable));
}
