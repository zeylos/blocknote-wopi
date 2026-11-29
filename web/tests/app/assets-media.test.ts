// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssetClient, BUSY_TRIES, type MediaLoad, ImageUploadError, MEDIA_CAP, UPLOAD_TRIES, noticeOfAnswer } from "../../src/app/assets";
import { createReuploader } from "../../src/app/reupload";
import * as Y from "yjs";
import { FRAGMENT_NAME } from "../../src/app/model";

const ids = Array.from({ length: 4 }, (_, i) => String(i + 1).repeat(32).slice(0, 32));
const text = (value: string): number[] => [...value].map((char) => char.charCodeAt(0));
const MP4 = new Uint8Array([0, 0, 0, 24, ...text("ftypisom"), 0, 0, 0, 0, ...new Array<number>(32).fill(7)]);
const OGG = new Uint8Array([...text("OggS"), 0, 2, 0, 0]);
const HTML = new TextEncoder().encode("<html><script>alert(1)</script>");
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const answer = (id: string, extra: object = {}) => json(201, { id, ext: "mp4", type: "video/mp4", size: 1, used: 10, budget: 1000, ...extra });

let counter = 0;
beforeEach(() => {
  counter = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test/${++counter}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

function client(fetchImpl: typeof fetch, options: Partial<ConstructorParameters<typeof AssetClient>[0]> = {}) {
  return new AssetClient({ origin: "http://localhost:8090", apiBase: "/api", fileId: "f 1", token: "tok", fetch: fetchImpl, sleep: async () => undefined, ...options });
}

describe("the notice of an answer for media", () => {
  it.each([
    [415, "media-type", "media-type"],
    [413, "media-too-large", "media-too-large"],
    [400, "bad-kind", "failed"],
    [429, "too-many-uploads", "busy"],
    [415, "image-type", "image-type"],
    [415, undefined, "image-type"],
  ] as const)("%i %s gives %s", (status, code, notice) => {
    expect(noticeOfAnswer(status, code)).toBe(notice);
  });
});

describe("the upload of a video, an audio file, and a file", () => {
  it("sends the File itself with the kind in the address, and reads 64 KiB at most", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer(ids[0]!));
    const file = new File([MP4], "clip.mp4", { type: "video/quicktime" });
    const slice = vi.spyOn(file, "slice");
    const asset = await client(fetchMock as never).upload(file, "media");
    expect(asset).toMatchObject({ id: ids[0], name: "clip.mp4" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("http://localhost:8090/api/assets?room=f%201&kind=media");
    expect(init?.body).toBe(file);
    expect(slice).toHaveBeenCalledWith(0, 65_536);
  });

  it("refuses a file that is not media for the kind media, and sends nothing", async () => {
    const fetchMock = vi.fn();
    await expect(client(fetchMock as never).upload(new File([HTML], "a.html"), "media")).rejects.toMatchObject({ notice: "media-type" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes any bytes for the kind file, SVG included", async () => {
    const svg = new File([new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")], "a.svg");
    const fetchMock = vi.fn<typeof fetch>(async () => answer(ids[1]!, { ext: "bin", type: "application/octet-stream" }));
    await client(fetchMock as never).upload(svg, "file");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("kind=file");
    expect(fetchMock.mock.calls[0]![1]?.body).toBe(svg);
  });

  it("names the limit of the media size in the notice, and sends nothing above it", async () => {
    const fetchMock = vi.fn();
    const error = await client(fetchMock as never, { maxMediaBytes: 2 * 1024 * 1024 }).upload(new File([new Uint8Array(3 * 1024 * 1024)], "big.bin"), "file").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImageUploadError);
    expect(error).toMatchObject({ notice: "media-too-large", detail: "2" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the budget of the launch configuration, then the used and budget of the answer, as a hint", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer(ids[0]!, { used: 900, budget: 1000 }));
    const assets = client(fetchMock as never, { assetBudget: 500 });
    await expect(assets.upload(new File([new Uint8Array(600)], "a.bin"), "file")).rejects.toMatchObject({ notice: "file-too-large" });
    expect(fetchMock).not.toHaveBeenCalled();
    await assets.upload(new File([new Uint8Array(100)], "b.bin"), "file");
    expect([assets.used, assets.budget]).toEqual([900, 1000]);
    await expect(assets.upload(new File([new Uint8Array(101)], "c.bin"), "file")).rejects.toMatchObject({ notice: "file-too-large" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows a local player at once for an uploaded media file, with no request", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer(ids[0]!));
    const assets = client(fetchMock as never);
    await assets.upload(new File([MP4], "clip.mp4"), "media");
    const found = assets.peekMedia(`asset:${ids[0]}`);
    expect(found).toMatchObject({ type: "video/mp4" });
    expect(assets.idOfAddress(found!.address)).toBe(ids[0]);
    expect(await assets.media(`asset:${ids[0]}`)).toBe(found);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("the media address", () => {
  const serve = (bodies: Record<string, Uint8Array>) =>
    vi.fn(async (input: RequestInfo | URL) => {
      const id = /assets\/([0-9a-f]{32})/.exec(String(input))?.[1] ?? "";
      const body = bodies[id];
      const type = body === OGG ? "audio/ogg" : body === MP4 ? "video/mp4" : "application/octet-stream";
      return body ? new Response(body as BodyInit, { status: 200, headers: { "Content-Type": type } }) : new Response("", { status: 404 });
    });

  it("makes one blob address for each id, with the sniffed type, and sends the bearer token", async () => {
    const fetchMock = serve({ [ids[0]!]: MP4 });
    const assets = client(fetchMock as never);
    const [a, b] = await Promise.all([assets.media(`asset:${ids[0]}`), assets.media(`asset:${ids[0]}`)]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ type: "video/mp4" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ headers: { Authorization: "Bearer tok" } });
    expect(counter).toBe(1);
  });

  it("gives null for a missing asset, an asset that is not media, and an address that is not asset:<id>", async () => {
    const assets = client(serve({ [ids[1]!]: HTML }) as never);
    expect(await assets.media(`asset:${ids[0]}`)).toBeNull();
    expect(await assets.media(`asset:${ids[1]}`)).toBeNull();
    expect(await assets.media("https://example.com/a.mp4")).toBeNull();
    expect(await assets.media("asset:../x")).toBeNull();
    expect(counter).toBe(0);
    const missing = new Response(MP4 as BodyInit, { status: 404, headers: { "Content-Type": "video/mp4" } });
    expect(await client((async () => missing) as never).media(`asset:${ids[0]}`)).toBeNull();
    expect(counter).toBe(0);
  });

  it("plays an audio file that a file block holds, by its bytes and not by the header", async () => {
    expect(await client(serve({ [ids[0]!]: OGG }) as never).media(`asset:${ids[0]}`)).toMatchObject({ type: "audio/ogg" });
  });

  it("holds two addresses at most, and revokes the oldest one that does not play", async () => {
    const assets = client(serve({ [ids[0]!]: MP4, [ids[1]!]: OGG, [ids[2]!]: MP4, [ids[3]!]: OGG }) as never);
    const evicted: string[] = [];
    assets.onMediaEvicted((id) => evicted.push(id));
    expect(MEDIA_CAP).toBe(2);
    const first = (await assets.media(`asset:${ids[0]}`)) as MediaLoad;
    await assets.media(`asset:${ids[1]}`);
    const release = assets.holdMedia(`asset:${ids[0]}`);
    await assets.media(`asset:${ids[2]}`);
    expect(evicted).toEqual([ids[1]]);
    expect(assets.peekMedia(`asset:${ids[0]}`)).toBe(first);
    release();
    await assets.media(`asset:${ids[3]}`);
    expect(evicted).toEqual([ids[1], ids[0]]);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(first.address);
  });

  it("refuses an answer whose type is not a media type before it reads the body", async () => {
    const blob = vi.fn();
    const fetchMock = vi.fn(async () => Object.assign(new Response(MP4 as BodyInit, { status: 200, headers: { "Content-Type": "application/octet-stream" } }), { blob }));
    expect(await client(fetchMock as never).media(`asset:${ids[0]}`)).toBeNull();
    expect(blob).not.toHaveBeenCalled();
  });

  it("runs two loads at most, and aborts the oldest load when a third starts", async () => {
    const signals = new Map<string, AbortSignal>();
    const release = new Map<string, () => void>();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const id = /assets\/([0-9a-f]{32})/.exec(String(input))![1]!;
      signals.set(id, init!.signal!);
      return new Promise<Response>((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        release.set(id, () => resolve(new Response(MP4 as BodyInit, { status: 200, headers: { "Content-Type": "video/mp4" } })));
      });
    });
    const assets = client(fetchMock as never);
    const loads = [0, 1, 2].map((i) => assets.media(`asset:${ids[i]}`));
    expect(signals.get(ids[0]!)!.aborted).toBe(true);
    expect(signals.get(ids[1]!)!.aborted).toBe(false);
    expect(signals.get(ids[2]!)!.aborted).toBe(false);
    expect(await loads[0]).toBe("aborted");
    release.get(ids[1]!)!();
    release.get(ids[2]!)!();
    expect(await loads[1]).toMatchObject({ type: "video/mp4" });
    expect(await loads[2]).toMatchObject({ type: "video/mp4" });
  });

  it("revokes each address at dispose", async () => {
    const assets = client(serve({ [ids[0]!]: MP4 }) as never);
    const found = (await assets.media(`asset:${ids[0]}`)) as MediaLoad;
    assets.dispose();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(found.address);
    expect(await assets.media(`asset:${ids[0]}`)).toBeNull();
  });
});

describe("the download", () => {
  it("gives the bytes as octet-stream, with a safe name, and revokes the address after 10 seconds", async () => {
    vi.useFakeTimers();
    try {
      const blobs: Blob[] = [];
      (URL.createObjectURL as ReturnType<typeof vi.fn>).mockImplementation((blob: Blob) => (blobs.push(blob), "blob:test/dl"));
      const clicked: { name: string; href: string; attached: boolean }[] = [];
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push({ name: this.download, href: this.href, attached: this.isConnected });
      });
      const fetchMock = vi.fn(async () => new Response(MP4 as BodyInit, { status: 200, headers: { "Content-Type": "image/svg+xml" } }));
      const assets = client(fetchMock as never);
      await assets.download(`asset:${ids[0]}`, "../a\u202egpj.exe");
      expect(blobs[0]!.type).toBe("application/octet-stream");
      expect(clicked).toEqual([{ name: ".._agpj.exe", href: "blob:test/dl", attached: true }]);
      expect(document.querySelector("a[download]")).toBeNull();
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test/dl");
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws the notice download-failed for a bad answer, a network error, and a bad address", async () => {
    const down = client(vi.fn(async () => new Response("", { status: 404 })) as never);
    await expect(down.download(`asset:${ids[0]}`, "a")).rejects.toMatchObject({ notice: "download-failed" });
    const broken = client(vi.fn(async () => Promise.reject(new TypeError("offline"))) as never);
    await expect(broken.download(`asset:${ids[0]}`, "a")).rejects.toMatchObject({ notice: "download-failed" });
    await expect(down.download("javascript:alert(1)", "a")).rejects.toMatchObject({ notice: "download-failed" });
  });
});

describe("the reupload of large bodies", () => {
  it("sends the kept File with the kind file, and waits and tries again after a 429", async () => {
    const waits: number[] = [];
    const answers = [201];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("", { status: 200 });
      const status = answers.shift()!;
      return status === 201 ? answer(ids[0]!) : json(status, { code: "too-many-uploads" });
    });
    const assets = client(fetchMock as never, { sleep: async (ms) => void waits.push(ms) });
    const file = new File([MP4], "clip.mp4");
    await assets.upload(file, "media");
    answers.push(429, 429, 201);
    fetchMock.mockClear();
    expect(await assets.reupload(ids[0]!)).toBe(true);
    expect(waits).toEqual([2000, 2000]);
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(3);
    expect(String(posts[0]![0])).toContain("kind=file");
    expect(posts[0]![1]?.body).toBe(file);
  });

  it("gives up after the tries of a 429 (3 more) for a reupload", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" ? json(429, { code: "too-many-uploads" }) : new Response("")));
    const assets = client(fetchMock as never);
    (assets as unknown as { kept: Map<string, unknown> }).kept.set(ids[0]!, { blob: new Blob([MP4]), name: "a" });
    expect(await assets.reupload(ids[0]!)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(BUSY_TRIES + 1);
  });

  it("sends the large bodies one at a time, after the small ones", async () => {
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment(FRAGMENT_NAME);
    for (const id of ids.slice(0, 3)) {
      const block = new Y.XmlElement("video");
      block.setAttribute("url", `asset:${id}`);
      fragment.push([block]);
    }
    const sizes = new Map([
      [ids[0]!, 20 * 1024 * 1024],
      [ids[1]!, 10],
      [ids[2]!, 30 * 1024 * 1024],
    ]);
    const order: string[] = [];
    let open = 0;
    let most = 0;
    const assets = {
      keptIds: () => ids.slice(0, 3),
      keptBytesOf: (id: string) => sizes.get(id)!,
      maxBytes: 10 * 1024 * 1024,
      headStatus: async () => 404,
      reupload: async (id: string) => {
        open++;
        most = Math.max(most, open);
        order.push(id);
        await new Promise((done) => setTimeout(done, 5));
        open--;
        return true;
      },
    };
    await createReuploader({ assets: assets as never, getDoc: () => doc, canWrite: () => true }).run();
    expect(order).toEqual([ids[1], ids[0], ids[2]]);
    expect(most).toBe(1);
  });
});

describe("the queue of the large uploads", () => {
  const large = (name: string) => new File([MP4, new Uint8Array(11 * 1024 * 1024)], name);

  it("sends two large files one at a time, and an upload tries again after a 429 and a 503", async () => {
    let open = 0;
    let most = 0;
    const answers = [429, 503, 201, 201];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      open++;
      most = Math.max(most, open);
      await Promise.resolve();
      open--;
      const status = answers.shift()!;
      return status === 201 ? answer(ids[answers.length]!) : json(status, { code: "too-many-uploads" });
    });
    const assets = client(fetchMock as never);
    const [first, second] = await Promise.all([assets.upload(large("a.mp4"), "media"), assets.upload(large("b.mp4"), "media")]);
    expect(first.id).not.toBe(second.id);
    expect(most).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("gives up after the tries and shows the failure", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json(429, { code: "too-many-uploads" }));
    await expect(client(fetchMock as never).upload(large("a.mp4"), "media")).rejects.toMatchObject({ status: 429, notice: "busy" });
    expect(fetchMock).toHaveBeenCalledTimes(BUSY_TRIES + 1);
  });

  it("stops the request at an early error answer, so the page does not send the rest of the file", async () => {
    let sent = 0;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      // The browser sends one slice of the body each millisecond, until the page ends the request. The server answers after 5 ms.
      const sender = setInterval(() => sent++, 1);
      init?.signal?.addEventListener("abort", () => clearInterval(sender));
      await new Promise((done) => setTimeout(done, 5));
      return json(429, { code: "too-many-uploads" });
    });
    await expect(client(fetchMock as never).upload(large("a.mp4"), "media")).rejects.toMatchObject({ status: 429, notice: "busy" });
    const atEnd = sent;
    await new Promise((done) => setTimeout(done, 30));
    expect(sent).toBe(atEnd);
    expect(fetchMock.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  });
});

const idOfBytes = (...parts: Uint8Array[]) => createHash("sha256").update(Buffer.concat(parts)).digest("hex").slice(0, 32);

describe("the budget hint", () => {
  it("does not refuse a file that the page kept, and refuses another file of the same size", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => answer(ids[0]!, { used: 950, budget: 1000 }));
    const assets = client(fetchMock as never);
    const kept = new File([MP4, new Uint8Array(20)], "kept.mp4", { lastModified: 5 });
    await assets.upload(kept, "media");
    await expect(assets.upload(new File([MP4, new Uint8Array(200)], "big.mp4"), "media")).rejects.toMatchObject({ notice: "file-too-large" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(assets.upload(new File([MP4, new Uint8Array(20)], "other.mp4", { lastModified: 5 }), "media")).rejects.toMatchObject({ notice: "file-too-large" });
    await expect(assets.upload(kept, "media")).resolves.toBeDefined();
    expect(assets.keeps(kept)).toBe(true);
    expect(assets.keeps(new File([MP4, new Uint8Array(20)], "other.mp4", { lastModified: 5 }))).toBe(false);
    expect(assets.keeps(new File([MP4, new Uint8Array(20)], "kept.mp4", { lastModified: 5 }))).toBe(true);
  });
});

describe("an upload that the shutdown cancels", () => {
  const large = () => new File([MP4, new Uint8Array(11 * 1024 * 1024)], "clip.mp4");

  it("keeps the block and the File, and the reupload sends the File when the server is back", async () => {
    let down = true;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method !== "POST") return new Response("", { status: 404 });
      const id = idOfBytes(MP4, new Uint8Array(11 * 1024 * 1024));
      return down ? json(503, { code: "shutting-down" }) : answer(id);
    });
    const assets = client(fetchMock as never);
    const file = large();
    const asset = await assets.upload(file, "media");
    const id = idOfBytes(MP4, new Uint8Array(11 * 1024 * 1024));
    expect(asset).toMatchObject({ id, ext: "mp4", type: "video/mp4", name: "clip.mp4" });
    expect(fetchMock).toHaveBeenCalledTimes(UPLOAD_TRIES + 1);
    expect(assets.keptIds()).toEqual([id]);
    expect(assets.peekMedia(`asset:${id}`)).toMatchObject({ type: "video/mp4" });
    down = false;
    fetchMock.mockClear();
    expect(await assets.reupload(id)).toBe(true);
    expect(fetchMock.mock.calls[0]![1]?.body).toBe(file);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("kind=file");
  });

  it("keeps a file block too, with the bin class", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json(503, { code: "shutting-down" }));
    const asset = await client(fetchMock as never).upload(new File([new Uint8Array(11 * 1024 * 1024)], "big.bin"), "file");
    expect(asset).toMatchObject({ ext: "bin", type: "application/octet-stream" });
  });

  it("still fails when the file is above the bytes that the page keeps, and after other refusals", async () => {
    const tooBig = client(vi.fn<typeof fetch>(async () => json(503, {})) as never, { keptBytes: 1024 });
    await expect(tooBig.upload(large(), "media")).rejects.toMatchObject({ status: 503 });
    const refused = client(vi.fn<typeof fetch>(async () => json(413, { code: "file-too-large" })) as never);
    await expect(refused.upload(large(), "media")).rejects.toMatchObject({ notice: "file-too-large" });
    expect(refused.keptIds()).toEqual([]);
  });

  it("waits and tries again after a network error, for a large body and for a small one", async () => {
    for (const file of [large(), new File([MP4], "a.mp4")]) {
      const answers: ("network" | 201)[] = ["network", "network", 201];
      const fetchMock = vi.fn<typeof fetch>(async () => {
        if (answers.shift() === "network") throw new TypeError("NetworkError");
        return answer(ids[0]!);
      });
      await client(fetchMock as never).upload(file, "media");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    }
  });

  it("tries again an upload that hangs when the page restarts its uploads", async () => {
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>((_url, init) => {
      calls++;
      if (calls > 1) return Promise.resolve(answer(ids[0]!));
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    });
    const assets = client(fetchMock as never);
    const sending = assets.upload(large(), "media");
    await vi.waitFor(() => expect(calls).toBe(1));
    assets.restartUploads();
    await expect(sending).resolves.toMatchObject({ id: ids[0] });
    expect(calls).toBe(2);
  });

  it("keeps the block and the File after the last network error while the connection of the page is down", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("NetworkError")));
    const assets = client(fetchMock as never, { connected: () => false });
    const kept: string[] = [];
    assets.onKeptLate((id) => kept.push(id));
    const asset = await assets.upload(new File([MP4], "a.mp4"), "media");
    expect(fetchMock).toHaveBeenCalledTimes(UPLOAD_TRIES + 1);
    expect(assets.keptIds()).toEqual([asset.id]);
    expect(kept).toEqual([asset.id]);
  });

  it("keeps the File after the last network error while the browser is offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetchMock = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("NetworkError")));
    const assets = client(fetchMock as never);
    const asset = await assets.upload(new File([MP4], "a.mp4"), "media");
    expect(assets.keptIds()).toEqual([asset.id]);
  });

  it("gives the network notice after the last network error while the connection of the page is up", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("NetworkError")));
    const assets = client(fetchMock as never, { connected: () => true });
    await expect(assets.upload(new File([MP4], "a.mp4"), "media")).rejects.toMatchObject({ notice: "network" });
    expect(fetchMock).toHaveBeenCalledTimes(UPLOAD_TRIES + 1);
    expect(assets.keptIds()).toEqual([]);
  });
});
