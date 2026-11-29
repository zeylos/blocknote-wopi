// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { AssetClient } from "../../src/app/assets";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const ID = "0123456789abcdef0123456789abcdef";
const created = () => new Response(JSON.stringify({ id: ID, ext: "png", type: "image/png", size: PNG.length }), { status: 201 });

function slowServer(delayMs: number) {
  const calls = { n: 0 };
  const fetchMock = vi.fn<typeof fetch>((_url, init) => {
    calls.n++;
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(created()), delayMs);
      init!.signal!.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  });
  return { calls, fetchMock };
}

const client = (fetchMock: typeof fetch) => new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock });

describe("restartUploads", () => {
  it("sends an image again after the page ended its request, with no notice", async () => {
    const { calls, fetchMock } = slowServer(50);
    const assets = client(fetchMock);
    const sending = assets.upload(new Blob([PNG as BlobPart]));
    await vi.waitFor(() => expect(calls.n).toBe(1));
    assets.restartUploads();
    await expect(sending).resolves.toMatchObject({ id: ID });
    expect(calls.n).toBe(2);
  });

  it("leaves a request alone that started after the loss", async () => {
    const { calls, fetchMock } = slowServer(50);
    const assets = client(fetchMock);
    const lostAt = Date.now() - 1000;
    const sending = assets.upload(new Blob([PNG as BlobPart]));
    await vi.waitFor(() => expect(calls.n).toBe(1));
    assets.restartUploads(lostAt);
    await expect(sending).resolves.toMatchObject({ id: ID });
    expect(calls.n).toBe(1);
  });

  it("sends a restarted media request again at once and does not use a try", async () => {
    const MP4 = new Uint8Array([0, 0, 0, 24, ...[..."ftypisom"].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...new Array<number>(32).fill(7)]);
    const { calls, fetchMock } = slowServer(50);
    const sleep = vi.fn(async () => undefined);
    const assets = new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f", token: "t", fetch: fetchMock, sleep, uploadTries: 1 });
    const sending = assets.upload(new Blob([MP4 as BlobPart], { type: "video/mp4" }), "media");
    for (let n = 1; n <= 3; n++) {
      await vi.waitFor(() => expect(calls.n).toBe(n));
      assets.restartUploads();
    }
    await expect(sending).resolves.toMatchObject({ id: ID });
    expect(calls.n).toBe(4);
    expect(sleep).not.toHaveBeenCalled();
  });
});
