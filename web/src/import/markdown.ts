import type { ImportResult } from "../export/types";
import { DEFAULT_PARSE_TIMEOUT_MS, parseInWorker } from "../app/parse/parse-in-worker";
import type { MdBlock } from "../profiles/markdown/blocks";
import { ImportRefused } from "./errors";
import { finish, refusalOf } from "./finish";
import { ImageStore } from "./images";
import { IMPORT_LIMITS, MIB } from "./limits";
import { Losses } from "./losses";
import { mapBlocks } from "./md-map";

const PARSE_TIMEOUT_MS = DEFAULT_PARSE_TIMEOUT_MS;

const DATA_DEFINITION = /^( {0,3}\[[^\]\n]{1,999}\]:[ \t]*<?)(data:[^\s>]*)/gm;
const DATA_INLINE = /(\]\([ \t]*<?)(data:[^)\s>]*)/g;

/**
 * Takes each long `data:` address out of the text and puts a short name in its place. The Markdown codec refuses a file above 1 MiB,
 * and a file with images that our export wrote is far above that. The images are checked after the parse, with their own bounds.
 */
function takeData(source: string): { text: string; restore(url: string): string; restoreAll(value: unknown): void } {
  const taken = new Map<string, string>();
  const nonce = Math.random().toString(36).slice(2, 10);
  const swap = (all: string, head: string, address: string): string => {
    if (address.length <= IMPORT_LIMITS.inlineDataChars) return all;
    const name = `data-import-${nonce}-${taken.size}`;
    taken.set(name, address);
    return head + name;
  };
  const text = source.includes("data:") ? source.replace(DATA_DEFINITION, swap).replace(DATA_INLINE, swap) : source;
  const names = new RegExp(`data-import-${nonce}-\\d+`, "g");
  const back = (value: string) => value.replace(names, (name) => taken.get(name) ?? name);
  // The swap works on the raw text and ignores the Markdown structure, so a name can reach code, plain text, or a formula.
  const restoreAll = (value: unknown): void => {
    if (taken.size === 0) return;
    const stack: unknown[] = [value];
    while (stack.length > 0) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          if (typeof node[i] === "string") node[i] = back(node[i] as string);
          else stack.push(node[i]);
        }
      } else if (typeof node === "object" && node !== null) {
        const record = node as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          if (typeof record[key] === "string") record[key] = back(record[key] as string);
          else stack.push(record[key]);
        }
      }
    }
  };
  return { text, restore: (url) => taken.get(url) ?? url, restoreAll };
}

function collectDefinitions(blocks: readonly MdBlock[], into: Map<string, { url: string; title?: string }>): void {
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.shift()!;
    if (block.type === "definition") {
      const props = block.props as { identifier?: string; url?: string; title?: string } | undefined;
      if (props?.identifier && props.url !== undefined && !into.has(props.identifier)) into.set(props.identifier, { url: props.url, ...(props.title ? { title: props.title } : {}) });
    }
    if (block.children) stack.push(...block.children);
  }
}

/** Reads a Markdown text into blocks of the rich format. A text or a result above a limit is refused with `ImportRefused`. */
export async function importMarkdown(source: string): Promise<ImportResult> {
  if (source.length > IMPORT_LIMITS.markdownChars) throw new ImportRefused("too-large", `${IMPORT_LIMITS.markdownChars / MIB} MiB of text`);
  const { text, restore, restoreAll } = takeData(source);
  const parsed = await parseInWorker("md", new TextEncoder().encode(text), {
    mode: typeof Worker === "undefined" ? "direct" : "worker",
    timeoutMs: PARSE_TIMEOUT_MS,
  });
  if (!parsed.ok) throw refusalOf(parsed.error);
  const blocks = parsed.blocks as unknown as MdBlock[];
  const definitions = new Map<string, { url: string; title?: string }>();
  collectDefinitions(blocks, definitions);
  const losses = new Losses();
  const images = new ImageStore();
  const mapped = mapBlocks(blocks, { losses, images, definitions, restore, keys: new Map() });
  restoreAll(mapped);
  return finish(mapped, images, losses);
}
