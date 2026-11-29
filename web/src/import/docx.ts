import type { ImportResult } from "../export/types";
import { checkDocx } from "./docx-bounds";
import type { ConvertOutput } from "./docx-protocol";
import { convertInWorker, type RunOptions } from "./docx-run";
import { ImportRefused } from "./errors";
import { finish } from "./finish";
import { HtmlMapper } from "./html-map";
import { ImageStore, bytesOfDataUrl } from "./images";
import { IMPORT_LIMITS, MIB } from "./limits";
import { Losses } from "./losses";

export interface DocxOptions extends RunOptions {
  /** Replaces the conversion. For a test. */
  convert?: (bytes: Uint8Array) => Promise<ConvertOutput>;
}

async function convert(bytes: Uint8Array, options: DocxOptions): Promise<ConvertOutput> {
  if (options.convert) return options.convert(bytes);
  if (typeof Worker !== "undefined" || options.createWorker) return convertInWorker(bytes, options);
  // The unit tests run with no worker. The build removes this branch, so the first load and the worker chunk stay apart.
  if (import.meta.env.MODE === "test") return (await import("./docx-convert")).convertDocx(bytes);
  throw new ImportRefused("failed");
}

/**
 * Reads a Word file into blocks of the rich format. The bounds of the file come first, then `mammoth` runs in a worker with a time
 * limit, and then this thread maps its HTML with a strict allow list. A file above a bound or a limit is refused with `ImportRefused`.
 */
export async function importDocx(bytes: Uint8Array, options: DocxOptions = {}): Promise<ImportResult> {
  checkDocx(bytes);
  const output = await convert(bytes, options);
  if (output.html.length > IMPORT_LIMITS.htmlChars) throw new ImportRefused("too-large", `${IMPORT_LIMITS.htmlChars / MIB} MiB of converted text`);
  const losses = new Losses();
  const store = new ImageStore();
  const document = new DOMParser().parseFromString(output.html, "text/html");
  const mapper = new HtmlMapper({
    losses,
    droppedKey: "docx-element",
    image(src) {
      const placeholder = /^docx-image:(\d+)$/.exec(src);
      if (placeholder) {
        const image = output.images[Number(placeholder[1])];
        return image ? store.add(image.bytes) : { ok: false, loss: "image-type" };
      }
      if (src === "docx-lost:size") return { ok: false, loss: "image-size" };
      if (src === "docx-lost:type") return { ok: false, loss: "image-type" };
      if (/^data:/i.test(src)) {
        const decoded = bytesOfDataUrl(src);
        if (decoded.kind === "bytes") return store.add(decoded.bytes);
        return { ok: false, loss: decoded.kind === "too-large" ? "image-size" : "image-type" };
      }
      return { ok: false, loss: "remote" };
    },
  });
  const blocks = mapper.blocks(document.body);
  for (const [key, count] of Object.entries(output.counts)) losses.add(key, count);
  return finish(blocks, store, losses);
}
