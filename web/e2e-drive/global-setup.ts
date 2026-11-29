import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { staleBuild } from "../tests/helpers/freshness";

const web = fileURLToPath(new URL("..", import.meta.url));
const root = join(web, "..");

export default function globalSetup(): void {
  if (process.env["BN_E2E_SKIP_BUILD_CHECK"]) return;
  const work = process.env["E2E_WORK_DIR"] ?? join(root, "e2e", ".work");
  const error = staleBuild(
    resolve(work, "bin", "blocknote-wopi"),
    [join(web, "src"), join(web, "dist"), join(root, "cmd"), join(root, "internal")],
    "run e2e/scripts/up.sh again (set BN_E2E_SKIP_BUILD_CHECK=1 to skip this check)",
  );
  if (error) throw new Error(`The service binary is not current. ${error}`);
}
