const MISSING_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120"><rect width="240" height="120" fill="#f1f1f1" stroke="#c8c8c8" stroke-dasharray="6 4"/><path d="M80 90l30-34 22 24 14-16 34 26z" fill="#c8c8c8"/><circle cx="96" cy="40" r="9" fill="#c8c8c8"/><path d="M60 20l120 80" stroke="#b04040" stroke-width="4"/></svg>';

/** The address that an image shows when the page cannot load it. It is a `data:` address: no request goes out. */
export const MISSING_IMAGE = `data:image/svg+xml,${encodeURIComponent(MISSING_SVG)}`;
