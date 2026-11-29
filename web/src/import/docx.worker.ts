import { convertDocx } from "./docx-convert";
import type { ConvertRequest, ConvertResponse } from "./docx-protocol";
import { ImportRefused } from "./errors";

interface WorkerScope {
  onmessage: ((event: MessageEvent<ConvertRequest>) => void) | null;
  postMessage(message: ConvertResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = async (event) => {
  try {
    const output = await convertDocx(event.data.bytes);
    scope.postMessage({ ok: true, output }, output.images.map((image) => image.bytes.buffer as ArrayBuffer));
  } catch (error) {
    if (error instanceof ImportRefused) scope.postMessage({ ok: false, reason: error.reason, ...(error.limit ? { limit: error.limit } : {}) });
    else scope.postMessage({ ok: false, reason: "failed" });
  }
};
