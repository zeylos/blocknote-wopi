import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// This file replaces the `test` block of vite.config.ts for vitest. `vite build` ignores it.
export default defineConfig({
  plugins: [react()],
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "tests/**/*.test.ts"],
    // The corpus folders hold clones of foreign repositories with their own test files.
    exclude: ["**/node_modules/**", "tests/corpus/**"],
    environment: "node",
    globalSetup: ["tests/helpers/global-setup.ts"],
    setupFiles: ["tests/helpers/formulas-setup.ts"],
    // Each test file of tests/relay starts its own Go servers: few workers keep the timing stable.
    maxWorkers: 3,
  },
});
