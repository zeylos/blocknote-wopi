import type { ExportDiagram, ExportImage, ExportResources } from "../../export/types";
import type { AssetClient } from "../assets";
import { imageSize } from "../assets";
import type { DrawBudget } from "../../profiles/docs/diagram";
import { convertSvgToPng, mermaidSvgRefusal, svgIntrinsicSize } from "../diagramPng";

const FORMULA_WAIT_MS = 5000;
// The draws of an export are not in the stall sum of the breaker, so this bound stops a document of many slow diagrams.
export const DIAGRAM_BUDGET_MS = 15_000;

async function pngOfCanvas(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** The Word format has no WebP type, so the page draws the image on a canvas and takes a PNG. An animation gives its first frame. */
export async function webpToPng(bytes: Uint8Array): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: "image/webp" }));
    try {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      const png = await pngOfCanvas(canvas);
      return png ? { bytes: png, width: bitmap.width, height: bitmap.height } : null;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

async function readImage(assets: AssetClient | undefined, url: string): Promise<ExportImage | null> {
  const found = assets ? await assets.bytes(url) : null;
  if (!found || found.type === "image/svg+xml") return null;
  if (found.type === "image/webp") {
    const png = await webpToPng(found.bytes);
    return png ? { ...png, type: "image/png" } : null;
  }
  const size = imageSize(found.bytes);
  return size ? { bytes: found.bytes, type: found.type, ...size } : null;
}

/** The presentation MathML of a formula: the page asks the formula worker that it uses for the drawing. A formula that does not draw gives null. */
async function readMathml(source: string, display: boolean): Promise<string | null> {
  const { formulaRenderer } = await import("../../profiles/docs/formula-service");
  const renderer = formulaRenderer();
  const known = renderer.peek(source, !display);
  if (known) return known.error || known.large || !known.html.includes("<math") ? null : known.html;
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      slot.close();
      resolve(value);
    };
    const slot = renderer.open((state) => {
      if (state.kind === "drawn") finish(state.html.includes("<math") ? state.html : null);
      else if (state.kind === "error" || state.kind === "large" || state.kind === "slow" || state.kind === "unavailable") finish(null);
    });
    const timer = setTimeout(() => finish(null), FORMULA_WAIT_MS);
    slot.want(source, !display);
  });
}

async function readDiagram(source: string, fontFamily: string | undefined, budget: DrawBudget): Promise<ExportDiagram | null> {
  const { drawDiagramSvg, MAX_RENDER_MS } = await import("../../profiles/docs/diagram");
  return drawDiagramSvg(source, fontFamily, async (svg) => {
    if (mermaidSvgRefusal(svg) !== null) return null;
    const blob = await convertSvgToPng(svg, MAX_RENDER_MS);
    return { png: new Uint8Array(await blob.arrayBuffer()), ...svgIntrinsicSize(svg) };
  }, budget);
}

/**
 * What an export asks from the page. The images come from the server of the file, the formulas from the formula worker, and the diagrams
 * from the guarded draw of the page. Each failure gives null, and the export then writes the source of the element.
 */
export function pageResources(assets: AssetClient | undefined, fontFamily?: string, diagramBudgetMs = DIAGRAM_BUDGET_MS): ExportResources {
  const budget: DrawBudget = { spentMs: 0, limitMs: diagramBudgetMs };
  return {
    image: (url) => readImage(assets, url).catch(() => null),
    mathml: (source, display) => readMathml(source, display).catch(() => null),
    diagram: (source) => readDiagram(source, fontFamily, budget).catch(() => null),
  };
}
