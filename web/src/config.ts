export interface LaunchConfig {
  fileId: string;
  fileName: string;
  // The editor that the server derives from the extension of the file name: md, txt, or docs.
  editor: string;
  userId: string;
  userName: string;
  canWrite: boolean;
  sessionToken: string;
  apiBase: string;
  wsPath: string;
  // True only in fake host mode. It enables the test hooks of the page.
  testHooks?: boolean;
  // The image limits of the server, for the docs editor only. A value that is not a positive number counts as absent.
  maxImageBytes?: number;
  maxImagePixels?: number;
  // The limit of one video, audio file, or file, and the bytes of the asset store, for the docs editor only.
  maxMediaBytes?: number;
  assetBudget?: number;
}

/** The value when it is a finite number above 0, else undefined. */
export function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The asset limits of the page configuration. A field that is absent or not a positive number gives undefined, and the caller uses its default. */
export function imageLimitsOf(config: Partial<LaunchConfig>): { maxBytes?: number; maxPixels?: number; maxMediaBytes?: number; assetBudget?: number } {
  const maxBytes = positiveNumber(config.maxImageBytes);
  const maxPixels = positiveNumber(config.maxImagePixels);
  const maxMediaBytes = positiveNumber(config.maxMediaBytes);
  const assetBudget = positiveNumber(config.assetBudget);
  return {
    ...(maxBytes !== undefined && { maxBytes }),
    ...(maxPixels !== undefined && { maxPixels }),
    ...(maxMediaBytes !== undefined && { maxMediaBytes }),
    ...(assetBudget !== undefined && { assetBudget }),
  };
}

// The server fills the element on /launch. A plain page load leaves it as "{}".
export function readLaunchConfig(doc: Document = document): Partial<LaunchConfig> {
  const raw = doc.getElementById("mw-config")?.textContent ?? "{}";
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Partial<LaunchConfig>) : {};
  } catch {
    return {};
  }
}
