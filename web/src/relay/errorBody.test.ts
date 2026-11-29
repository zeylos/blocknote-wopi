import { describe, expect, it } from "vitest";
import { errorCodeOf } from "./client";
import { MAX_ERROR_BODY_BYTES, readErrorBody } from "./errorBody";

function streamOf(chunks: Uint8Array[], onPull: () => void): Response {
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull();
      if (at < chunks.length) controller.enqueue(chunks[at++]!);
      else controller.close();
    },
  });
  return new Response(body, { status: 500 });
}

describe("readErrorBody", () => {
  it("returns a small JSON body so that the code can be read", async () => {
    const json = new TextEncoder().encode(JSON.stringify({ code: "editor-mismatch" }));
    const body = await readErrorBody(streamOf([json.slice(0, 5), json.slice(5)], () => undefined));
    expect(errorCodeOf(body)).toBe("editor-mismatch");
  });

  it("returns an empty buffer for an empty answer", async () => {
    expect((await readErrorBody(new Response(null, { status: 204 })))?.byteLength).toBe(0);
  });

  it("stops after the limit on a long streamed body and returns undefined", async () => {
    const chunk = new Uint8Array(1024).fill(65);
    let pulls = 0;
    const res = streamOf(Array.from({ length: 100_000 }, () => chunk), () => pulls++);
    expect(await readErrorBody(res)).toBeUndefined();
    expect(pulls).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES / 1024 + 3);
  });

  it("accepts a body of exactly the limit", async () => {
    const body = await readErrorBody(new Response(new Uint8Array(MAX_ERROR_BODY_BYTES)));
    expect(body?.byteLength).toBe(MAX_ERROR_BODY_BYTES);
  });

  it("returns undefined when the stream fails", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error("broken")) });
    expect(await readErrorBody(new Response(body))).toBeUndefined();
  });
});
