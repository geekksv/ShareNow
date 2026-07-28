// Browser-side plumbing for the transfer tests.
//
// The File System Access pickers open native OS dialogs that no automation
// tool can drive, so they are the one thing stubbed here. Everything else -
// the React app, the signaling socket, the RTCPeerConnection, the
// DataChannels, the chunking, the backpressure loop and the write queue - is
// the real production code path.

import { chromium } from "playwright";
import { existsSync } from "node:fs";

const CANDIDATE_BROWSERS = [
  "/root/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome",
  "/root/.cache/ms-playwright/chromium-1228/chrome-linux/chrome",
];

export function resolveBrowserPath() {
  return CANDIDATE_BROWSERS.find((p) => existsSync(p)) ?? undefined;
}

export async function launchBrowser() {
  return chromium.launch({
    headless: true,
    executablePath: resolveBrowserPath(),
    args: [
      "--no-sandbox",
      // Chrome otherwise replaces local ICE candidates with .local mDNS names,
      // which do not resolve inside a container - the two contexts could never
      // gather a usable candidate pair.
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  });
}

/**
 * Records every RTCPeerConnection the page creates, so a test can sever a live
 * connection mid-transfer. Purely test-side - the app has no test hooks in it.
 */
export async function instrumentPeerConnections(context) {
  await context.addInitScript(() => {
    const Original = window.RTCPeerConnection;
    window.__test = window.__test || {};
    window.__test.pcs = [];
    window.RTCPeerConnection = new Proxy(Original, {
      construct(target, args) {
        const pc = new target(...args);
        window.__test.pcs.push(pc);
        return pc;
      },
    });
  });
}

/**
 * The same deterministic xorshift32 payload the sender stub generates, but
 * built in Node.
 *
 * Kept next to the in-page version deliberately: the two must stay identical
 * or a test that feeds bytes in from outside the page can't compare hashes
 * against one that generates them inside it.
 */
export function makePayload(len, seed = 0x5a17c0de) {
  const out = Buffer.allocUnsafe(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;  s >>>= 0;
    out[i] = s & 0xff;
  }
  return out;
}

/**
 * Strips the File System Access API from a context, so the page sees what
 * Firefox and Safari see.
 */
export async function withoutFileSystemAccess(context) {
  await context.addInitScript(() => {
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  });
}

/**
 * Records the size of every DataChannel message the page sends.
 *
 * This is the throughput regression guard, expressed as a fact rather than a
 * stopwatch: if the wire chunk size silently falls back to the 16 KiB floor
 * instead of the negotiated SCTP maximum, the transfer gets ~2x slower and
 * this histogram shows it deterministically, with no timing flakiness.
 */
export async function instrumentSendSizes(context) {
  await context.addInitScript(() => {
    window.__test = window.__test || {};
    window.__test.sendSizes = {};
    const originalSend = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (data) {
      const size = data && typeof data === "object" && "byteLength" in data ? data.byteLength : -1;
      window.__test.sendSizes[size] = (window.__test.sendSizes[size] ?? 0) + 1;
      return originalSend.call(this, data);
    };
  });
}

/**
 * Counts the chunks the receiver hands to the Service Worker download.
 *
 * Each `target.write()` in the receive pipeline becomes exactly one
 * `download-chunk` postMessage to the worker, so this is the receiver-side
 * write count - the batching regression guard, now that bytes go to a real
 * download instead of an in-page file stub. If write batching broke and the
 * receiver forwarded one message per arriving DataChannel frame, this count
 * would balloon to match the send count.
 */
export async function instrumentSwChunks(context) {
  await context.addInitScript(() => {
    window.__test = window.__test || {};
    window.__test.swChunkCount = 0;
    const proto = ServiceWorker.prototype;
    const original = proto.postMessage;
    proto.postMessage = function (message, ...rest) {
      if (message && message.type === "download-chunk") window.__test.swChunkCount += 1;
      return original.call(this, message, ...rest);
    };
  });
}

/**
 * Fake "open file" picker yielding `size` bytes of deterministic xorshift32
 * data, recording the source SHA-256.
 *
 * Real entropy matters: an all-zero payload would hide chunk-boundary and
 * offset bugs behind coincidentally-equal bytes.
 */
export async function stubSenderPicker(context, { size, seed = 0x5a17c0de, fileName = "payload.bin" }) {
  await context.addInitScript(
    ({ size: n, seed: s0, fileName: name }) => {
      const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const makeBytes = (len, seed) => {
        const out = new Uint8Array(len);
        let s = seed >>> 0;
        for (let i = 0; i < len; i++) {
          s ^= s << 13; s >>>= 0;
          s ^= s >>> 17;
          s ^= s << 5;  s >>>= 0;
          out[i] = s & 0xff;
        }
        return out;
      };

      window.__test = window.__test || {};
      window.showSaveFilePicker = window.showSaveFilePicker || (async () => {
        throw new Error("not used on sender");
      });
      window.showOpenFilePicker = async () => {
        const bytes = makeBytes(n, s0);
        window.__test.srcSize = bytes.byteLength;
        window.__test.srcHash = toHex(await crypto.subtle.digest("SHA-256", bytes));
        const file = new File([bytes], name, {
          type: "application/octet-stream",
          lastModified: 1700000000000,
        });
        return [{ kind: "file", name, getFile: async () => file }];
      };
    },
    { size, seed, fileName },
  );
}

/**
 * Fake "open file" picker returning SEVERAL files with relative paths (a
 * multi-item / folder selection). Each file's `webkitRelativePath` carries its
 * path so the app preserves subfolders. Records the per-file SHA-256 and the
 * whole-set SHA-256 (over the concatenated payload, in order) for the test to
 * verify the delivered .zip against.
 *
 * `specs`: [{ path, size, seed }].
 */
export async function stubSenderMultiFiles(context, specs) {
  await context.addInitScript((specs) => {
    const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const makeBytes = (len, seed) => {
      const out = new Uint8Array(len);
      let s = seed >>> 0;
      for (let i = 0; i < len; i++) {
        s ^= s << 13; s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;  s >>>= 0;
        out[i] = s & 0xff;
      }
      return out;
    };

    window.__test = window.__test || {};
    window.showSaveFilePicker = window.showSaveFilePicker || (async () => {
      throw new Error("not used on sender");
    });
    window.showOpenFilePicker = async () => {
      const handles = specs.map((spec) => {
        const bytes = makeBytes(spec.size, spec.seed);
        const name = spec.path.split("/").pop();
        const file = new File([bytes], name, { type: "application/octet-stream" });
        Object.defineProperty(file, "webkitRelativePath", { value: spec.path });
        return { kind: "file", name, path: spec.path, bytes, getFile: async () => file };
      });

      const total = handles.reduce((n, h) => n + h.bytes.length, 0);
      const flat = new Uint8Array(total);
      let at = 0;
      for (const h of handles) { flat.set(h.bytes, at); at += h.bytes.length; }

      window.__test.srcFiles = await Promise.all(
        handles.map(async (h) => ({
          path: h.path,
          size: h.bytes.length,
          hash: toHex(await crypto.subtle.digest("SHA-256", h.bytes)),
        })),
      );
      window.__test.srcHash = toHex(await crypto.subtle.digest("SHA-256", flat));
      return handles.map((h) => ({ kind: "file", name: h.name, getFile: h.getFile }));
    };
  }, specs);
}

export function captureDiagnostics(page, label, sink) {
  page.on("console", (msg) => {
    if (msg.type() === "error") sink.push(`[${label}] console.error: ${msg.text()}`);
  });
  page.on("pageerror", (err) => sink.push(`[${label}] pageerror: ${err.message}`));
}

export async function openApp(context, origin, label, sink) {
  const page = await context.newPage();
  captureDiagnostics(page, label, sink);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  return page;
}
