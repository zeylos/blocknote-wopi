import { expect, type Page } from "@playwright/test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RunningServer } from "../tests/helpers/server";
import type { ProfileBlock } from "../src/profiles";
import { txtProfile } from "../src/profiles/txt";
import { editorBlocks, editorLocator, featureFilesIn, waitSelectionSynced } from "./helpers";

const CORPUS = join(import.meta.dirname, "..", "tests", "corpus");
export const TXT_FEATURES_DIR = join(CORPUS, "txt-features");
const TXT_REAL_DIR = process.env["BN_TXT_CORPUS_DIR"] ?? join(CORPUS, "txt-real");

export interface TxtCase {
  label: string;
  bytes: Buffer;
}

export const txtFeatureCases = (): TxtCase[] =>
  featureFilesIn(TXT_FEATURES_DIR, ".txt").map((name) => ({ label: `features/${name}`, bytes: readFileSync(join(TXT_FEATURES_DIR, name)) }));

/** The foreign text files, or an empty list when the folder is absent. */
export const txtRealCases = (): TxtCase[] =>
  existsSync(TXT_REAL_DIR) ? readdirSync(TXT_REAL_DIR).sort().map((name) => ({ label: `real/${name}`, bytes: readFileSync(join(TXT_REAL_DIR, name)) })) : [];

export const hostBytes = async (server: RunningServer, name: string): Promise<Buffer> => Buffer.from(await server.getFile(name));

/** Waits until the file on the host has exactly these bytes. A failure shows the bytes as escaped text. */
export async function expectHostBytes(server: RunningServer, name: string, expected: string | Uint8Array): Promise<void> {
  const want = Buffer.from(typeof expected === "string" ? new TextEncoder().encode(expected) : expected);
  await expect.poll(async () => JSON.stringify((await hostBytes(server, name)).toString("latin1")), { timeout: 15_000 }).toBe(JSON.stringify(want.toString("latin1")));
}

const textOfBlock = (block: unknown): string =>
  ((block as { content?: { text?: string }[] }).content ?? []).map((item) => item.text ?? "").join("");

/** The text of each block of the live editor. A line with only a tab or a space keeps it. */
export async function lineTexts(page: Page): Promise<string[]> {
  return (await editorBlocks(page)).map(textOfBlock);
}

/** The bytes that the product writes for the blocks of the live editor, with the file facts of the original bytes. */
export async function editorFileBytes(page: Page, original: Uint8Array): Promise<Uint8Array> {
  const parsed = txtProfile.parse(original);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return txtProfile.serialise((await editorBlocks(page)) as ProfileBlock[], parsed.meta);
}

/** Puts the caret in the line `index`: at the start, at the end, or after `offset` characters. */
export async function caretInLine(page: Page, index: number, offset: "start" | "end" | number = "end"): Promise<void> {
  await editorLocator(page).locator(".bn-block-content").nth(index).click({ position: { x: 4, y: 8 } });
  await page.keyboard.press(offset === "end" ? "End" : "Home");
  if (typeof offset === "number") for (let i = 0; i < offset; i++) await page.keyboard.press("ArrowRight");
  await waitSelectionSynced(page);
}
