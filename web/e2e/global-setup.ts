import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { staleBuild } from "../tests/helpers/freshness";

const web = fileURLToPath(new URL("..", import.meta.url));

export default function globalSetup(): void {
  if (process.env["BN_E2E_SKIP_BUILD_CHECK"]) return;
  const error = staleBuild(
    join(web, "dist", "index.html"),
    ["src", "index.html", "vite.config.ts", "package-lock.json"].map((path) => join(web, path)),
    "run `npm run build` in web/ (set BN_E2E_SKIP_BUILD_CHECK=1 to skip this check)",
  );
  if (error) throw new Error(`The page build is not current. ${error}`);
}
