import * as Y from "yjs";
import { assetIdOf, type AssetClient } from "./assets";
import { FRAGMENT_NAME } from "./model";

/** The most requests that one run keeps open at the same time. */
export const REUPLOAD_CONCURRENCY = 4;

/** The ids of the `asset:<id>` addresses that the blocks of the document hold in an element attribute named `url`. */
export function assetIdsOf(doc: Y.Doc): Set<string> {
  const ids = new Set<string>();
  const stack: Y.XmlFragment[] = [doc.getXmlFragment(FRAGMENT_NAME)];
  for (let fragment = stack.pop(); fragment; fragment = stack.pop()) {
    for (const node of fragment.toArray()) {
      if (!(node instanceof Y.XmlElement)) continue;
      const id = assetIdOf(node.getAttribute("url"));
      if (id !== null) ids.add(id);
      stack.push(node);
    }
  }
  return ids;
}

export interface Reuploader {
  /** Starts a run. A call during a run asks for one more run after it. The promise ends with the last run. */
  run(): Promise<void>;
  /** The promise of the run in progress, or null when none runs. */
  pending(): Promise<void> | null;
}

/**
 * Sends the kept bytes of an upload again when the server lost them. A run asks `HEAD` for each kept id that the document
 * names, and it uploads after a 404 only. A failure changes nothing: the next run tries again.
 */
export function createReuploader(options: { assets: AssetClient; getDoc: () => Y.Doc; canWrite: () => boolean }): Reuploader {
  const { assets, getDoc, canWrite } = options;
  let running: Promise<void> | null = null;
  let again = false;

  async function once(): Promise<void> {
    if (!canWrite()) return;
    const kept = assets.keptIds();
    if (kept.length === 0) return;
    const named = assetIdsOf(getDoc());
    const wanted = kept.filter((id) => named.has(id));
    // A body above the image limit takes a large slot of the server, and each room has one: the large ones go one at a time, after the small ones.
    const queue = wanted.filter((id) => assets.keptBytesOf(id) <= assets.maxBytes);
    const large = wanted.filter((id) => assets.keptBytesOf(id) > assets.maxBytes);
    const worker = async (list: string[]) => {
      for (let id = list.shift(); id !== undefined; id = list.shift()) {
        if ((await assets.headStatus(id)) === 404) await assets.reupload(id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(REUPLOAD_CONCURRENCY, queue.length) }, () => worker(queue)));
    await worker(large);
  }

  async function loop(): Promise<void> {
    do {
      again = false;
      try {
        await once();
      } catch (error) {
        console.error("asset upload again:", error);
      }
    } while (again);
  }

  return {
    pending: () => running,
    run() {
      again = true;
      running ??= loop().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
