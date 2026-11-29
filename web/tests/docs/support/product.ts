import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { createCollabEditor } from "../../../src/app/CollabEditor";
import { blocksOf, seedDocument } from "../../../src/app/model";
import { tick, viewOf } from "../../markdown/support/editor";
import { profile } from "./profile";

export interface Outcome {
  parse: "refused" | "ok";
  refusal?: string;
  seedError?: string;
  bindError?: string;
  localUpdates?: number;
  /** The blocks read back from the shared document, as the parse reads them. */
  yjsEqual?: boolean;
  /** The blocks of a real editor that is bound to the shared document. */
  liveEqual?: boolean;
  detail?: string;
}

const canonical = (blocks: unknown): string => JSON.stringify(blocks);

/** Sends one document through the product path: parse, seed, read back, and a bound editor. It reports instead of throwing. */
export async function throughProduct(bytes: Uint8Array): Promise<Outcome> {
  const parsed = profile.parse(bytes);
  if (!parsed.ok) return { parse: "refused", refusal: `${parsed.error.code}: ${parsed.error.message}` };
  const out: Outcome = { parse: "ok" };
  const doc = new Y.Doc();
  try {
    seedDocument(profile, doc, parsed);
  } catch (error) {
    out.seedError = String(error).slice(0, 300);
    return out;
  }
  const want = canonical(parsed.blocks.length > 0 ? parsed.blocks : [{ type: "paragraph" }]);
  const reread = (blocks: unknown): { equal: boolean; detail: string } => {
    const again = profile.parse(profile.serialise(blocks as never, {}));
    return again.ok ? { equal: canonical(again.blocks) === want, detail: canonical(again.blocks).slice(0, 300) } : { equal: false, detail: again.error.message };
  };
  try {
    const read = reread(blocksOf(profile, doc));
    out.yjsEqual = read.equal;
    if (!read.equal) out.detail = `yjs: ${read.detail}`;
  } catch (error) {
    out.seedError = `read back: ${String(error).slice(0, 300)}`;
  }
  let updates = 0;
  doc.on("update", () => updates++);
  const element = document.createElement("div");
  document.body.appendChild(element);
  try {
    const editor = createCollabEditor(profile, doc, new Awareness(doc), { id: "u", name: "U" }, "en");
    editor.mount(element);
    editor.isEditable = true;
    await tick(10);
    viewOf(editor as never).state.doc.check();
    const read = reread(editor.document);
    out.liveEqual = read.equal;
    if (!read.equal) out.detail = `${out.detail ?? ""} live: ${read.detail}`;
    editor.unmount();
  } catch (error) {
    out.bindError = String(error).slice(0, 300);
  } finally {
    element.remove();
  }
  out.localUpdates = updates;
  return out;
}

export const sound = (outcome: Outcome): boolean =>
  outcome.parse === "refused" || (outcome.seedError === undefined && outcome.bindError === undefined && outcome.localUpdates === 0 && outcome.yjsEqual === true && outcome.liveEqual === true);
