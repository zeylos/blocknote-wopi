import { createServer, type Server } from "node:http";

// A free range for the probe. A socket on port 0 accepts no connection in the sandbox, so the probe binds a fixed port.
const FIRST_PORT = 38_400;
const LAST_PORT = 38_899;

export interface Probe {
  origin: string;
  hits: string[];
  close(): Promise<void>;
}

/** A server on 127.0.0.1 that records each request. A test must make one control request first and see it in `hits`. */
export async function startProbe(): Promise<Probe> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
    res.end("x");
  });
  const start0 = FIRST_PORT + Math.floor(Math.random() * (LAST_PORT - FIRST_PORT));
  for (let i = 0; i <= LAST_PORT - FIRST_PORT; i++) {
    const port = FIRST_PORT + ((start0 - FIRST_PORT + i) % (LAST_PORT - FIRST_PORT + 1));
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (bound) {
      return {
        origin: `http://127.0.0.1:${port}`,
        hits,
        close: () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      };
    }
  }
  throw new Error(`No free port from ${FIRST_PORT} to ${LAST_PORT} for the probe`);
}

/** The control request. It throws when the probe does not see a request from this process. */
export async function controlProbe(probe: Probe): Promise<void> {
  const before = probe.hits.length;
  await fetch(`${probe.origin}/control`);
  if (probe.hits.length <= before) throw new Error("The probe did not see the control request, so zero hits would prove nothing");
}
