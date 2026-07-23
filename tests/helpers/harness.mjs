// Boots the real signaling server and a static server for the real production
// build, so tests run against shipped artifacts rather than mocks.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const WEB_DIST = join(REPO_ROOT, "frontend", "dist");
export const SERVER_ENTRY = join(REPO_ROOT, "backend", "server.js");

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/** Starts backend/server.js as a real child process, the same way `npm start` does. */
export async function startSignalingServer({ port, allowedOrigins = "", env = {} } = {}) {
  if (!existsSync(SERVER_ENTRY)) throw new Error(`Server missing: ${SERVER_ENTRY}`);

  const resolvedPort = port ?? (await getFreePort());
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(resolvedPort),
      ALLOWED_ORIGINS: allowedOrigins,
      // Every test client shares 127.0.0.1, so the production burst of 5 would
      // starve later tests of pairing codes. The rate-limit test starts its own
      // server with the real defaults.
      CREATE_RATE_BURST: "500",
      CREATE_RATE_PER_MIN: "6000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const logs = [];
  child.stdout.on("data", (d) => logs.push(String(d)));
  child.stderr.on("data", (d) => logs.push(String(d)));

  await waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${resolvedPort}/healthz`);
        return res.ok;
      } catch {
        return false;
      }
    },
    { label: `signaling server on :${resolvedPort}` },
  );

  // Tests kill this server mid-flight on purpose and then stop it again during
  // teardown, so stop() has to be idempotent. Checking `exitCode != null` is
  // not enough: after a SIGKILL Node leaves exitCode null and reports the
  // signal in signalCode instead, so the guard passes, a fresh "exit" listener
  // is attached for an event that already fired, and the await never settles.
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  return {
    port: resolvedPort,
    url: `http://127.0.0.1:${resolvedPort}`,
    logs,
    async stop() {
      if (exited || child.exitCode != null || child.signalCode != null) return;
      const done = new Promise((r) => child.once("exit", r));
      child.kill("SIGKILL");
      await done;
    },
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/**
 * Serves frontend/dist, synthesising /config.json so the built bundle points at
 * whichever ephemeral signaling port this run got. Exercises the real runtime
 * config path rather than a build-time constant.
 */
export async function startStaticServer({ signalingUrl, root = WEB_DIST } = {}) {
  if (!existsSync(join(root, "index.html"))) {
    throw new Error(`Frontend not built: ${root}/index.html missing. Run "npm run build".`);
  }
  const port = await getFreePort();
  const configBody = JSON.stringify({ signalingUrl });

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/config.json") {
      res.writeHead(200, { "content-type": MIME[".json"], "cache-control": "no-store" });
      res.end(configBody);
      return;
    }

    const rel = normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
    let filePath = join(root, rel);
    if (!filePath.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(root, "index.html"); // SPA rewrite
    }
    res.writeHead(200, {
      "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    createReadStream(filePath).pipe(res);
  });

  // Chrome holds keep-alive sockets open after its context closes, and
  // server.close() waits for every existing connection to end - without
  // destroying them here, teardown blocks forever at 0% CPU.
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise((r) => server.listen(port, "127.0.0.1", r));

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async stop() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    },
  };
}
