import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

// KaTeX runs only in the formula worker. Each other importer of `katex` (`@blocknote/math-block`, Mermaid) gets a stub that throws, so a
// formula in a diagram label ends as a diagram error. The build gives the worker bundle its own plugin list, so it gets the real package.
// The dev server shares this list with the worker, so the importer of the worker is the exception.
const KATEX_STUB = "\0katex-main-thread-stub";
const katexStub: Plugin = {
  name: "katex-main-thread-stub",
  enforce: "pre",
  resolveId(source, importer) {
    return source === "katex" && !importer?.endsWith("/src/profiles/docs/katex-core.ts") ? KATEX_STUB : null;
  },
  load(id) {
    if (id !== KATEX_STUB) return null;
    return [
      "class ParseError extends Error {}",
      "const refuse = () => { throw new Error('KaTeX runs only in the formula worker.'); };",
      "export default { ParseError, renderToString: refuse, render: refuse };",
    ].join("\n");
  },
};

export default defineConfig({
  plugins: [react(), katexStub],
  resolve: {
    alias: {
      // The "browser" build of this package calls `document.createElement` when it loads, so the parse worker fails with it.
      "decode-named-character-reference": fileURLToPath(new URL("./node_modules/decode-named-character-reference/index.js", import.meta.url)),
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    // Dev server proxies to the Go binary that BLOCKNOTE_WOPI_DEV_TARGET names.
    proxy: {
      "/api": process.env.BLOCKNOTE_WOPI_DEV_TARGET ?? "http://localhost:8080",
      "/ws": { target: process.env.BLOCKNOTE_WOPI_DEV_TARGET ?? "http://localhost:8080", ws: true },
    },
  },
});
