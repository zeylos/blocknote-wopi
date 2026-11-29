import type { ExportImage, ExportOptions, ExportResources } from "../../../src/export/types";

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const JPEG = Uint8Array.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);

export const options: ExportOptions = { title: "Test", language: "en" };

/** Two addresses give an image, and each other address gives null, as an asset that the page cannot load does. */
export function fakeResources(known: Record<string, ExportImage> = {}): ExportResources {
  const images: Record<string, ExportImage> = {
    "asset:00000000000000000000000000000001": { bytes: PNG, type: "image/png", width: 10, height: 10 },
    "asset:00000000000000000000000000000002": { bytes: JPEG, type: "image/jpeg", width: 20, height: 10 },
    ...known,
  };
  return {
    image: async (url) => images[url] ?? null,
    mathml: async () => null,
    diagram: async () => null,
  };
}

export const PNG_BASE64 = Buffer.from(PNG).toString("base64");
export const JPEG_BASE64 = Buffer.from(JPEG).toString("base64");

export const text = (value: string, styles?: Record<string, unknown>) => (styles ? { type: "text", text: value, styles } : { type: "text", text: value });
export const para = (...content: unknown[]) => ({ type: "paragraph", content });
export const block = (type: string, content: unknown[] | string | undefined, props?: Record<string, unknown>, children?: unknown[]) => ({
  type,
  ...(props ? { props } : {}),
  ...(content !== undefined ? { content } : {}),
  ...(children ? { children } : {}),
});
