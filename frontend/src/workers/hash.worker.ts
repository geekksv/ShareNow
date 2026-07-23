import { createSHA256 } from "hash-wasm";

/**
 * Incremental SHA-256, off the main thread.
 *
 * `SubtleCrypto.digest` cannot stream — it needs the whole input at once,
 * which for a 100GB file is exactly the buffering this app exists to avoid.
 * hash-wasm updates chunk by chunk instead.
 *
 * It runs in a worker because this is the one genuinely CPU-bound job here,
 * and at 30 MB/s it would otherwise compete with rendering for the same
 * thread. (The WebRTC connection itself still cannot move here —
 * RTCPeerConnection does not exist in workers.)
 */
type Incoming =
  | { type: "init"; id: string }
  | { type: "update"; id: string; chunk: ArrayBuffer }
  | { type: "digest"; id: string };

let hasher: Awaited<ReturnType<typeof createSHA256>> | null = null;
let ready: Promise<void> | null = null;

self.addEventListener("message", (event: MessageEvent<Incoming>) => {
  const message = event.data;

  if (message.type === "init") {
    ready = createSHA256().then((h) => {
      hasher = h;
      hasher.init();
    });
    void ready.then(() => self.postMessage({ type: "ready", id: message.id }));
    return;
  }

  if (message.type === "update") {
    void ready?.then(() => hasher?.update(new Uint8Array(message.chunk)));
    return;
  }

  if (message.type === "digest") {
    void ready?.then(() => {
      self.postMessage({ type: "digest", id: message.id, hex: hasher?.digest("hex") ?? "" });
    });
  }
});
