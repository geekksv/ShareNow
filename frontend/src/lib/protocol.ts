// Wire protocol shared by the signaling server and the browser client.
//
// The server side is plain JS and uses these as documentation rather than
// importing them; keeping one authoritative copy here avoids a workspace
// package for what is ultimately a handful of type aliases.

export type PeerRole = "sender" | "receiver";

export type SignalKind = "offer" | "answer" | "ice-candidate";

export type ServerErrorCode = "CODE_NOT_FOUND" | "CODE_EXPIRED" | "CODE_TAKEN" | "RATE_LIMITED";

export type ServerMessage =
  | { type: "created"; code: string; expiresInSec: number }
  | { type: "waiting" }
  | { type: "paired"; peerRole: PeerRole }
  | { type: "signal"; kind: SignalKind; data: unknown }
  | { type: "peer-left" }
  | { type: "error"; code: ServerErrorCode; message: string }
  | { type: "pong" };

// --- DataChannel control messages (distinct from signaling above) ---

/** One entry in a multi-item transfer; `path` includes any subfolders. */
export interface ManifestEntry {
  path: string;
  size: number;
}

export type ControlMessage =
  | {
      type: "transfer-meta";
      transferId: string;
      fileName: string;
      fileSize: number;
      fileLastModified: number;
      chunkSize: number;
      /**
       * Present only for a multi-item transfer (several files and/or a folder).
       * The files stream back-to-back in this order and the receiver bundles
       * them into a single .zip, recreating subfolders from each `path`. When
       * absent, this is the single-file path (direct save, resumable) and
       * fileName/fileSize describe that one file.
       */
      manifest?: { files: ManifestEntry[]; totalBytes: number };
    }
  | { type: "receiver-ready"; transferId: string }
  // Sent instead of `receiver-ready` when the receiver already holds part of
  // the file and wants the sender to skip ahead. See send-pipeline.ts.
  | { type: "resume-request"; transferId: string; fromOffset: number }
  // Sent after the last chunk. The receiver compares it against its own
  // running digest, so a silently corrupted transfer reports a mismatch
  // instead of success.
  | { type: "file-digest"; transferId: string; sha256: string };

/**
 * Conservative floor for a single SCTP message, used only when the connection
 * won't tell us its real limit.
 *
 * The actual send size is negotiated per connection from
 * `RTCSctpTransport.maxMessageSize` (see pickChunkSize in send-pipeline.ts).
 * Hardcoding 16 KiB here was costing roughly an order of magnitude: it is the
 * cross-browser-safe value, but this app is Chrome/Edge-only anyway because it
 * requires the File System Access API, so the interop headroom bought nothing.
 * Chrome negotiates 256 KiB.
 */
export const MIN_CHUNK_SIZE = 16 * 1024;

/** Never exceed this even if the connection would allow more. */
export const MAX_CHUNK_SIZE = 256 * 1024;

/**
 * How much of the file is read per `arrayBuffer()` call, independent of the
 * wire chunk size.
 *
 * Read granularity dominates throughput far more than message size does.
 * Measured in Chromium against an in-memory blob (zero disk I/O, so these are
 * pure API-overhead ceilings): 16 KiB reads cap at 30 MB/s, 64 KiB at 111 MB/s,
 * 256 KiB at 277 MB/s, and 4 MiB at 481 MB/s. Only one block is resident at a
 * time, so 100GB transfers are unaffected.
 */
export const READ_BLOCK_SIZE = 4 * 1024 * 1024;

/**
 * How much the receiver accumulates before issuing a `write()`.
 *
 * Batching cuts FileSystemWritableFileStream call overhead. The byte counter
 * only advances once a write resolves, so the resume offset always reflects
 * what is genuinely on disk rather than what merely arrived.
 */
export const WRITE_BATCH_SIZE = 1 * 1024 * 1024;

/**
 * Chrome hard-caps a DataChannel's send queue at 16 MiB and throws
 * OperationError ("send queue is full") the moment a send would exceed it. It
 * does not block and it does not drop. Any high-water mark must therefore sit
 * well BELOW this, or the `bufferedAmount > HIGH_WATER_MARK` guard is
 * unreachable - Chrome throws first - and every transfer dies at ~16 MiB with
 * backpressure having never engaged once.
 */
export const CHROME_SEND_QUEUE_LIMIT = 16 * 1024 * 1024;

/** Pause reading the file above this much buffered. 8 MiB of headroom. */
export const HIGH_WATER_MARK = 8 * 1024 * 1024;

/**
 * Resume once the send queue has drained below this.
 *
 * Deliberately high (half the high-water mark): letting the queue drain to
 * near-empty before refilling risks the link going idle while we wait on the
 * next read. Keeping several MiB queued at all times is what keeps the pipe
 * saturated.
 */
export const LOW_WATER_MARK = 4 * 1024 * 1024;

/**
 * End-of-file marker, sent as a *string* on the *data* channel.
 *
 * Both details matter. SCTP only guarantees ordering within a single channel,
 * so a completion signal on the separate `control` channel can overtake the
 * final chunks still in flight on `data` and truncate the file. And a string
 * is unambiguously distinguishable from the binary ArrayBuffer chunks it
 * terminates, so no length-prefix framing is needed to tell them apart.
 */
export const TRANSFER_COMPLETE_SENTINEL = "__SHARENOW_TRANSFER_COMPLETE__";

/**
 * Deliberate-stop marker, sent on the *data* channel for exactly the same
 * reason as the completion sentinel above.
 *
 * A cancel has to arrive before the peer notices the channel closing,
 * otherwise the close is indistinguishable from a network fault and the
 * receiver drops into a reconnect loop waiting for someone who deliberately
 * left. Sending it on the control channel loses that race - SCTP orders
 * messages within a channel, never across two - so it has to travel on the
 * same channel as the data it interrupts.
 */
export const TRANSFER_CANCELLED_PREFIX = "__SHARENOW_TRANSFER_CANCELLED__";

export interface CancelInfo {
  by: "sender" | "receiver";
  reason: string;
}

export function encodeCancel(info: CancelInfo): string {
  return TRANSFER_CANCELLED_PREFIX + JSON.stringify(info);
}

/** Returns null for anything that isn't a cancel marker. */
export function decodeCancel(data: unknown): CancelInfo | null {
  if (typeof data !== "string" || !data.startsWith(TRANSFER_CANCELLED_PREFIX)) return null;
  try {
    return JSON.parse(data.slice(TRANSFER_CANCELLED_PREFIX.length)) as CancelInfo;
  } catch {
    return { by: "sender", reason: "The transfer was cancelled." };
  }
}
