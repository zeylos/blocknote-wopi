import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

// Builds the Go test server one time for each vitest run. The workers read its path from the environment.
// A failed build is not fatal: the tests that need the server build it themselves.
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.BLOCKNOTE_WOPI_BIN) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "blocknote-wopi-bin-"));
  const teardown = async () => {
    delete process.env.BLOCKNOTE_WOPI_PREBUILT;
    delete process.env.BLOCKNOTE_WOPI_FAKEWOPI_PREBUILT;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const out = join(dir, "blocknote-wopi-test");
    await run("go", ["build", "-o", out, "./cmd/blocknote-wopi"], { cwd: repoRoot });
    process.env.BLOCKNOTE_WOPI_PREBUILT = out;
    const fakeOut = join(dir, "fakewopi-test");
    await run("go", ["build", "-o", fakeOut, "./cmd/fakewopi"], { cwd: repoRoot });
    process.env.BLOCKNOTE_WOPI_FAKEWOPI_PREBUILT = fakeOut;
  } catch (err) {
    console.warn(`global setup: the Go build failed, the tests build the server themselves: ${String(err)}`);
  }
  return teardown;
}
