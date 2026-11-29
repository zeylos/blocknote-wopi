// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetClient, type ImageNotice } from "../../src/app/assets";
import { capFileDrop } from "../../src/app/CollabEditor";
import { MAX_PASTED_IMAGES } from "../../src/app/images";
import { profile } from "../docs/support/profile";
import { open, type Opened } from "./support/paste";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const tick = (ms = 50) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function server() {
  let uploads = 0;
  const fetchMock = (async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "POST") {
      uploads++;
      const id = createHash("sha256").update(init!.body as Uint8Array).update(String(uploads)).digest("hex").slice(0, 32);
      return new Response(JSON.stringify({ id, ext: "png", type: "image/png", size: 12 }), { status: 201 });
    }
    return new Response(PNG, { status: 200, headers: { "Content-Type": "image/png" } });
  }) as unknown as typeof fetch;
  return { assets: new AssetClient({ origin: "http://localhost", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock }), count: () => uploads };
}

let current: Opened | null = null;
afterEach(() => {
  current?.el.remove();
  current = null;
});

const files = (count: number) => Array.from({ length: count }, (_, i) => new File([PNG as BlobPart], `p${i}.png`, { type: "image/png" }));
const dropOf = (list: File[]) => ({ dataTransfer: { files: list } as unknown as DataTransfer, clientX: 0, clientY: 0, preventDefault: vi.fn(), stopPropagation: vi.fn() });

describe("a drop of image files", () => {
  it("is left to BlockNote when the count is at the paste limit", async () => {
    const s = server();
    current = await open(JSON.stringify({ format: 1, schema: 1, blocks: [] }), profile, { assets: s.assets });
    const event = dropOf(files(MAX_PASTED_IMAGES));
    expect(capFileDrop(event, current.editor, s.assets, vi.fn())).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("uploads at most the paste limit and tells the user about the rest", async () => {
    const s = server();
    const notices: ImageNotice[] = [];
    current = await open(JSON.stringify({ format: 1, schema: 1, blocks: [] }), profile, { assets: s.assets });
    const event = dropOf(files(MAX_PASTED_IMAGES + 30));
    expect(capFileDrop(event, current.editor, s.assets, (notice) => notices.push(notice))).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
    await vi.waitFor(() => expect(notices).toContain("dropped"));
    await tick();
    expect(s.count()).toBe(MAX_PASTED_IMAGES);
    const images = (current.editor.document as unknown as { type: string }[]).filter((block) => block.type === "image");
    expect(images).toHaveLength(MAX_PASTED_IMAGES);
  });
});
