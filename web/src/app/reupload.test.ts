import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { AssetClient } from "./assets";
import { FRAGMENT_NAME } from "./model";
import { createReuploader } from "./reupload";

const ID = "00000000000000000000000000000001";

function docWithImage(): Y.Doc {
  const doc = new Y.Doc();
  const image = new Y.XmlElement("image");
  image.setAttribute("url", `asset:${ID}`);
  doc.getXmlFragment(FRAGMENT_NAME).insert(0, [image]);
  return doc;
}

describe("the pending run of the upload again", () => {
  it("is null when no run started, and holds the run until the bytes went again", async () => {
    const order: string[] = [];
    let release: (status: number) => void = () => undefined;
    const assets = {
      keptIds: () => [ID],
      keptBytesOf: () => 10,
      maxBytes: 1024,
      headStatus: () => new Promise<number>((resolve) => (release = resolve)),
      reupload: async () => void order.push("upload"),
    } as unknown as AssetClient;
    const doc = docWithImage();
    const reuploader = createReuploader({ assets, getDoc: () => doc, canWrite: () => true });
    expect(reuploader.pending()).toBeNull();

    void reuploader.run();
    const pending = reuploader.pending();
    expect(pending).not.toBeNull();
    void pending!.then(() => order.push("push may go"));
    release(404);
    await pending;
    expect(order).toEqual(["upload", "push may go"]);
    expect(reuploader.pending()).toBeNull();
  });
});
