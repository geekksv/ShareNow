import {
  MIN_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  READ_BLOCK_SIZE,
  CHROME_SEND_QUEUE_LIMIT,
  HIGH_WATER_MARK,
  LOW_WATER_MARK,
  TRANSFER_COMPLETE_SENTINEL,
  decodeCancel,
} from "./protocol";
import type { BufferedControlChannel } from "./buffered-channel";

// Fail at module load rather than mysteriously stalling ~16 MiB into a
// multi-hour transfer. See CHROME_SEND_QUEUE_LIMIT in protocol.ts.
if (HIGH_WATER_MARK >= CHROME_SEND_QUEUE_LIMIT) {
  throw new Error("HIGH_WATER_MARK must stay below Chrome's 16 MiB DataChannel send-queue limit");
}

export interface SendProgress {
  sentBytes: number;
  totalBytes: number;
}

export interface SendOptions {
  /** Negotiated SCTP limit, from WebRtcTransport.maxMessageSize. */
  maxMessageSize?: number | null;
  abortSignal?: AbortSignal;
  /** Fed every byte as it is read, for end-to-end integrity verification. */
  onBytes?: (chunk: Uint8Array) => void;
  /** Resolves to the whole-file digest once sending finishes. */
  digest?: () => Promise<string>;
}

/**
 * Largest message this connection will actually carry, clamped to sane bounds.
 *
 * Read from the connection rather than hardcoded: `maxMessageSize` is already
 * the negotiated minimum of both peers, so honouring it is safe, and Chrome
 * reports 16x more than the old fixed 16 KiB.
 */
export function pickChunkSize(maxMessageSize: number | null | undefined): number {
  if (!maxMessageSize || !Number.isFinite(maxMessageSize)) return MIN_CHUNK_SIZE;
  return Math.max(MIN_CHUNK_SIZE, Math.min(MAX_CHUNK_SIZE, Math.floor(maxMessageSize)));
}

/**
 * Streams `file` over `data`.
 *
 * Read size and wire size are deliberately independent. The file is read in
 * large blocks (one `arrayBuffer()` per READ_BLOCK_SIZE) because per-call
 * overhead - not bandwidth - is what capped the old per-16-KiB loop at ~30 MB/s
 * even with no disk or network involved. Each block is then sliced in memory
 * into connection-sized messages. Only one block plus the next one being
 * prefetched is ever resident, so 100GB transfers stay flat in memory.
 */
export async function sendFile(
  file: File,
  transferId: string,
  control: BufferedControlChannel,
  data: RTCDataChannel,
  onProgress: (progress: SendProgress) => void,
  options: SendOptions = {},
): Promise<void> {
  const { maxMessageSize, abortSignal, onBytes, digest } = options;
  const chunkSize = pickChunkSize(maxMessageSize);

  data.bufferedAmountLowThreshold = LOW_WATER_MARK;

  // A cancel from the receiver arrives on the data channel (see
  // TRANSFER_CANCELLED_PREFIX), so watch for it for the whole transfer, not
  // just during the initial handshake.
  let peerCancel: TransferCancelled | null = null;
  const onPeerMessage = (ev: MessageEvent) => {
    const info = decodeCancel(ev.data);
    if (info) peerCancel = new TransferCancelled(info.by, info.reason);
  };
  data.addEventListener("message", onPeerMessage);

  /** Throws if the peer cancelled or we were aborted locally. */
  const checkStop = () => {
    if (peerCancel) throw peerCancel;
    if (abortSignal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
  };

  try {
    control.send({
      type: "transfer-meta",
      transferId,
      fileName: file.name,
      fileSize: file.size,
      fileLastModified: file.lastModified,
      chunkSize,
    });

    // Blocking here is load-bearing. A DataChannel does not buffer for a
    // listener that has not been attached yet, and the receiver is sitting in a
    // native save dialog for however long a human takes. Anything sent before
    // it answers is discarded silently, producing a corrupt file that still
    // reports success.
    const fromOffset = await waitForReceiverIntent(control, transferId, data);
    checkStop();

    let sentBytes = fromOffset;
    onProgress({ sentBytes, totalBytes: file.size });

    await streamFileBlocks(file, fromOffset, chunkSize, data, checkStop, (piece) => {
      onBytes?.(piece);
      sentBytes += piece.byteLength;
      onProgress({ sentBytes, totalBytes: file.size });
    });

    // Digest first, sentinel last. The receiver needs the expected hash in
    // hand before completion fires, and the sentinel must stay the final
    // thing on this channel.
    if (digest) {
      control.send({ type: "file-digest", transferId, sha256: await digest() });
    }

    // On the data channel, not control - see TRANSFER_COMPLETE_SENTINEL.
    data.send(TRANSFER_COMPLETE_SENTINEL);
  } finally {
    data.removeEventListener("message", onPeerMessage);
  }
}

/**
 * Streams one file over `data` from `fromOffset`, in READ_BLOCK_SIZE reads
 * sliced into connection-sized messages, with backpressure. Calls `onPiece`
 * with each wire chunk (a copied Uint8Array) so the caller can hash and account
 * for progress. Sends no meta/digest/sentinel - that's the caller's job. Shared
 * by sendFile (single) and sendFiles (multi) so both use the exact same,
 * tuned loop.
 */
async function streamFileBlocks(
  file: File,
  fromOffset: number,
  chunkSize: number,
  data: RTCDataChannel,
  checkStop: () => void,
  onPiece: (piece: Uint8Array) => void,
): Promise<void> {
  const readBlock = (start: number): Promise<ArrayBuffer> | null => {
    if (start >= file.size) return null;
    return file.slice(start, Math.min(start + READ_BLOCK_SIZE, file.size)).arrayBuffer();
  };

  let blockStart = fromOffset;
  // Prefetch: the next block is read while the current one is being sent, so
  // disk I/O overlaps the network instead of alternating with it.
  let pending = readBlock(blockStart);

  while (pending) {
    checkStop();

    const block = new Uint8Array(await pending);
    const nextStart = blockStart + block.byteLength;
    pending = readBlock(nextStart);

    for (let offset = 0; offset < block.byteLength; offset += chunkSize) {
      checkStop();

      // `while`, not `if`: a single bufferedamountlow event only proves the
      // queue dipped below the threshold at that instant, not that it is still
      // below it now.
      while (data.bufferedAmount > HIGH_WATER_MARK) {
        await waitForBufferedAmountLow(data);
        checkStop();
        if (data.readyState !== "open") throw new Error("Connection closed mid-transfer.");
      }

      if (data.readyState !== "open") throw new Error("Connection closed mid-transfer.");

      const end = Math.min(offset + chunkSize, block.byteLength);
      // slice() copies, which matters: send() is asynchronous underneath and a
      // subarray view would alias a buffer we are about to reuse.
      const piece = block.slice(offset, end);
      onPiece(piece);
      data.send(piece.buffer);
    }

    blockStart = nextStart;
  }
}

/** A file plus its path within the transfer (subfolders included). */
export interface OutgoingFile {
  file: File;
  path: string;
}

/**
 * Streams several files (and/or a folder) as one transfer: a manifest, then
 * each file's bytes back-to-back, then the whole-set digest and the completion
 * sentinel. The receiver bundles them into a single .zip. Not resumable - see
 * receive-pipeline.
 */
export async function sendFiles(
  files: OutgoingFile[],
  transferId: string,
  control: BufferedControlChannel,
  data: RTCDataChannel,
  onProgress: (progress: SendProgress) => void,
  options: SendOptions = {},
): Promise<void> {
  const { maxMessageSize, abortSignal, onBytes, digest } = options;
  const chunkSize = pickChunkSize(maxMessageSize);
  const totalBytes = files.reduce((n, f) => n + f.file.size, 0);

  data.bufferedAmountLowThreshold = LOW_WATER_MARK;

  let peerCancel: TransferCancelled | null = null;
  const onPeerMessage = (ev: MessageEvent) => {
    const info = decodeCancel(ev.data);
    if (info) peerCancel = new TransferCancelled(info.by, info.reason);
  };
  data.addEventListener("message", onPeerMessage);

  const checkStop = () => {
    if (peerCancel) throw peerCancel;
    if (abortSignal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
  };

  try {
    control.send({
      type: "transfer-meta",
      transferId,
      fileName: `${files.length} files`, // cosmetic; receiver names the zip from the manifest
      fileSize: totalBytes,
      fileLastModified: 0,
      chunkSize,
      manifest: { files: files.map((f) => ({ path: f.path, size: f.file.size })), totalBytes },
    });

    // Same load-bearing block as single-file: don't push bytes until the
    // receiver has a destination open and a listener attached. Multi-item is
    // not resumable, so the offset is always 0.
    await waitForReceiverIntent(control, transferId, data);
    checkStop();

    let sentBytes = 0;
    onProgress({ sentBytes, totalBytes });

    for (const { file } of files) {
      await streamFileBlocks(file, 0, chunkSize, data, checkStop, (piece) => {
        onBytes?.(piece);
        sentBytes += piece.byteLength;
        onProgress({ sentBytes, totalBytes });
      });
    }

    if (digest) {
      control.send({ type: "file-digest", transferId, sha256: await digest() });
    }
    data.send(TRANSFER_COMPLETE_SENTINEL);
  } finally {
    data.removeEventListener("message", onPeerMessage);
  }
}

function waitForBufferedAmountLow(channel: RTCDataChannel): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      channel.removeEventListener("bufferedamountlow", done);
      channel.removeEventListener("close", done);
      channel.removeEventListener("error", done);
      resolve();
    };
    // Waking on close/error too: a peer that vanishes while we are paused for
    // backpressure would otherwise leave this promise pending forever, and the
    // transfer would hang with no error and a frozen progress bar.
    channel.addEventListener("bufferedamountlow", done, { once: true });
    channel.addEventListener("close", done, { once: true });
    channel.addEventListener("error", done, { once: true });
  });
}

/**
 * Waits for the receiver to say where to start: `receiver-ready` for a fresh
 * transfer, or `resume-request` with a byte offset when it already holds part
 * of the file. Returns the offset to begin sending from.
 */
async function waitForReceiverIntent(
  control: BufferedControlChannel,
  transferId: string,
  data: RTCDataChannel,
): Promise<number> {
  // Without these, a receiver that closes the tab at the save dialog - or
  // cancels while we're still waiting - leaves the sender pending on an ack
  // that will never come.
  const lost = new AbortController();
  const onLost = () =>
    lost.abort(new Error("The receiver disconnected before the transfer started."));
  const onCancel = (ev: MessageEvent) => {
    const info = decodeCancel(ev.data);
    if (info) lost.abort(new TransferCancelled(info.by, info.reason));
  };
  data.addEventListener("close", onLost, { once: true });
  data.addEventListener("error", onLost, { once: true });
  data.addEventListener("message", onCancel);

  try {
    const message = await control.waitFor(
      (m) => (m.type === "receiver-ready" || m.type === "resume-request") && m.transferId === transferId,
      lost.signal,
    );
    return message.type === "resume-request" ? message.fromOffset : 0;
  } finally {
    data.removeEventListener("close", onLost);
    data.removeEventListener("error", onLost);
    data.removeEventListener("message", onCancel);
  }
}

/** The peer deliberately stopped, as opposed to the connection failing. */
export class TransferCancelled extends Error {
  readonly by: "sender" | "receiver";

  constructor(by: "sender" | "receiver", reason: string) {
    super(reason);
    this.name = "TransferCancelled";
    this.by = by;
  }
}
