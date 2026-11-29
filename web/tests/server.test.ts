import { afterAll, beforeAll, expect, test } from "vitest";
import { startServer, type RunningServer } from "./helpers/server";

let server: RunningServer;

beforeAll(async () => {
  server = await startServer();
}, 120_000);

afterAll(async () => {
  await server?.stop();
});

test("the server answers /healthz in fake host mode", async () => {
  const r = await fetch(`${server.url}/healthz`);
  expect(await r.text()).toBe("ok");
  expect(await server.fakeState()).toMatchObject({ size: 0, putCount: 0, hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
});
