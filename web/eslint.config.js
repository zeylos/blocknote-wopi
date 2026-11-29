import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "playwright-report/", "test-results/", "coverage/", "playwright-report-drive/", "test-results-drive/", "tests/corpus/.cache/", "tests/corpus/real/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: { complexity: ["error", 20] },
  },
  {
    files: ["scripts/**/*.mjs", "tests/**/*.ts", "e2e/**/*.ts", "e2e-drive/**/*.{ts,mjs}", "*.ts"],
    languageOptions: { globals: globals.node },
  },
);
