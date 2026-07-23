/*
 * ShareNow download Service Worker.
 *
 * Gives Firefox and Safari a way to receive large files without holding them
 * in memory. The page streams chunks here by postMessage; this worker answers
 * a navigation to /__download/<id> with a Response whose body is fed by those
 * chunks, so the browser treats it as an ordinary download and writes it
 * straight to disk.
 *
 * This is the technique streamsaver popularised, implemented in-repo. The
 * reason for not using that package is precisely that it loads its worker from
 * a third-party origin (jimmywarting.github.io) - every download's control
 * plane would route through someone else's domain, which is untenable for an
 * app whose entire premise is that no third party touches your file.
 *
 * Chunks are sent as messages rather than a transferred ReadableStream:
 * transferable streams need Firefox 103+/Safari 16.4+, while postMessage works
 * anywhere a Service Worker does.
 */

const pending = new Map();

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || typeof message !== "object") return;

  if (message.type === "download-init") {
    const { id, fileName, fileSize } = message;
    let controllerRef = null;
    let closed = false;
    const queue = [];

    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller;
        for (const chunk of queue.splice(0)) controller.enqueue(chunk);
        if (closed) controller.close();
      },
      // Backpressure: the browser pulls as it writes to disk, and we relay
      // that back to the page so a fast peer can't grow an unbounded queue in
      // here. Without it the worker becomes the memory hog the whole design
      // is trying to avoid.
      pull() {
        broadcast({ type: "download-ready", id });
      },
      cancel() {
        closed = true;
        pending.delete(id);
        broadcast({ type: "download-cancelled", id });
      },
    });

    pending.set(id, {
      stream,
      fileName,
      fileSize,
      push(chunk) {
        if (controllerRef) controllerRef.enqueue(chunk);
        else queue.push(chunk);
      },
      finish() {
        closed = true;
        if (controllerRef) {
          try {
            controllerRef.close();
          } catch {
            // Already closed by a cancel.
          }
        }
        // Safe to forget only now. The Response already holds the stream, so
        // dropping the map entry here doesn't disturb a download still
        // draining - but dropping it any earlier would strand every chunk
        // that has yet to arrive.
        pending.delete(id);
      },
    });

    event.source?.postMessage({ type: "download-registered", id });
    return;
  }

  const entry = pending.get(message.id);
  if (!entry) return;

  if (message.type === "download-chunk") {
    entry.push(new Uint8Array(message.chunk));
  } else if (message.type === "download-end") {
    entry.finish();
  } else if (message.type === "download-abort") {
    entry.finish();
    pending.delete(message.id);
  }
});

function broadcast(payload) {
  self.clients.matchAll().then((clients) => {
    for (const client of clients) client.postMessage(payload);
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const match = /^\/__download\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (!match) return;

  const entry = pending.get(match[1]);
  if (!entry || entry.claimed) {
    event.respondWith(new Response("No such transfer", { status: 404 }));
    return;
  }
  // One download per id, but the entry stays in `pending` so incoming chunks
  // can still find it.
  entry.claimed = true;

  const headers = new Headers({
    "content-type": "application/octet-stream",
    // encodeURIComponent + filename* keeps non-ASCII names intact.
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(entry.fileName)}`,
  });
  // Only when known: a wrong Content-Length truncates the download.
  if (Number.isFinite(entry.fileSize) && entry.fileSize > 0) {
    headers.set("content-length", String(entry.fileSize));
  }

  event.respondWith(new Response(entry.stream, { headers }));
});
