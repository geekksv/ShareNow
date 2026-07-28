import { TRANSFER_COMPLETE_SENTINEL, WRITE_BATCH_SIZE, decodeCancel } from "./protocol";
import type { ManifestEntry } from "./protocol";
import type { BufferedControlChannel } from "./buffered-channel";
import type { FileSink, RequestSink } from "./file-sink";
import { TransferCancelled } from "./send-pipeline";
import { ZipStreamWriter, zipName } from "./zip-sink";

export interface ReceiveProgress {
  receivedBytes: number;
  totalBytes: number;
}

export interface TransferMeta {
  transferId: string;
  fileName: string;
  fileSize: number;
  /** Present for a multi-item transfer; drives the zip bundling. */
  manifest?: { files: ManifestEntry[]; totalBytes: number };
}

/**
 * Thrown when the channel dies mid-transfer with bytes already committed.
 *
 * Carries the sink so the caller can decide whether a resume is even possible
 * — only the File System Access sink can be reopened and appended to, and only
 * for a single-file transfer.
 */
export class TransferInterrupted extends Error {
  readonly bytesWritten: number;
  readonly meta: TransferMeta;
  readonly sink: FileSink;

  constructor(bytesWritten: number, meta: TransferMeta, sink: FileSink) {
    super("Connection lost mid-transfer.");
    this.name = "TransferInterrupted";
    this.bytesWritten = bytesWritten;
    this.meta = meta;
    this.sink = sink;
  }
}

export interface ReceiveOptions {
  /** Carried over from an interrupted attempt to continue where it stopped. */
  resume?: { fromOffset: number; sink: FileSink };
  /** Feeds each written chunk to a hasher for end-to-end verification. */
  onBytes?: (chunk: Uint8Array) => void;
}

/** Common surface of a single-file sink and the multi-file zip writer. */
interface WriteTarget {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/**
 * Streams incoming chunks straight to disk. Nothing is accumulated beyond one
 * write batch, which is what keeps a 100GB receive within a few MB of RAM.
 *
 * Single-file transfers write the bytes directly to the sink (resumable).
 * Multi-item transfers (meta carries a manifest) pipe the same byte stream
 * through a streaming zip that recreates the files/folders as one .zip; those
 * are not resumable. Either way the raw payload is hashed for end-to-end
 * verification, independent of the container.
 */
export async function receiveFile(
  control: BufferedControlChannel,
  data: RTCDataChannel,
  requestSink: RequestSink,
  onProgress: (progress: ReceiveProgress) => void,
  options: ReceiveOptions = {},
): Promise<string | null> {
  // Always consumed, including on resume: the sender re-announces the file on
  // every attempt, and leaving it unread would strand it in the queue.
  const meta = await waitForMeta(control);
  const manifest = meta.manifest;
  const totalBytes = manifest ? manifest.totalBytes : meta.fileSize;

  const resuming = options.resume;
  const sink = resuming
    ? resuming.sink
    : await requestSink(
        manifest
          ? { fileName: zipName(manifest.files), fileSize: manifest.totalBytes }
          : { fileName: meta.fileName, fileSize: meta.fileSize },
      );

  // For a multi-item transfer the bytes flow through a streaming zip; for a
  // single file they go straight to the sink.
  const target: WriteTarget = manifest ? new ZipStreamWriter(sink, manifest.files) : sink;
  let writtenBytes = resuming ? resuming.fromOffset : 0;

  return await new Promise<string | null>((resolve, reject) => {
    let writeQueue: Promise<void> = Promise.resolve();
    let sawSentinel = false;
    let settled = false;

    // Arriving chunks are coalesced into one write per WRITE_BATCH_SIZE.
    // `writtenBytes` only advances once a write resolves, so a resume offset
    // always describes bytes genuinely committed rather than bytes merely
    // received - resending a little is harmless, claiming to have written
    // something we didn't is not.
    let batch: Uint8Array[] = [];
    let batchBytes = 0;

    const flush = () => {
      if (batchBytes === 0) return;
      const pieces = batch;
      const total = batchBytes;
      batch = [];
      batchBytes = 0;

      writeQueue = writeQueue
        .then(async () => {
          const merged = new Uint8Array(total);
          let at = 0;
          for (const piece of pieces) {
            merged.set(piece, at);
            at += piece.byteLength;
          }
          await target.write(merged);
          options.onBytes?.(merged);
          writtenBytes += total;
          onProgress({ receivedBytes: writtenBytes, totalBytes });
        })
        .catch(reject);
    };

    const onMessage = (ev: MessageEvent<ArrayBuffer | string>) => {
      if (ev.data === TRANSFER_COMPLETE_SENTINEL) {
        sawSentinel = true;
        flush();
        writeQueue
          .then(() => target.close())
          .then(async () => {
            settled = true;
            resolve(await waitForDigest(control, meta.transferId));
          }, reject);
        return;
      }

      // Arrives on this channel, in order with the chunks it interrupts, so it
      // is guaranteed to be seen before the close it precedes. That ordering is
      // what lets us tell a deliberate stop from a network fault.
      const cancelled = decodeCancel(ev.data);
      if (cancelled) {
        if (settled) return;
        settled = true;
        flush();
        writeQueue
          .then(() => target.abort())
          .catch(() => {})
          .then(() => reject(new TransferCancelled(cancelled.by, cancelled.reason)));
        return;
      }

      batch.push(new Uint8Array(ev.data as ArrayBuffer));
      batchBytes += (ev.data as ArrayBuffer).byteLength;
      if (batchBytes >= WRITE_BATCH_SIZE) flush();
    };

    // If the sender dies, the peer connection often stays "connected" and the
    // signaling socket stays up, so nothing else would ever tell this side to
    // stop - it would sit on a half-written file behind a frozen progress bar
    // indefinitely.
    const onChannelLost = () => {
      if (sawSentinel || settled) return; // normal teardown after completion
      settled = true;
      flush();
      writeQueue
        .then(() => target.abort())
        .catch(() => {})
        .then(() =>
          reject(
            // A zip stream can't be reopened and appended, so a multi-item
            // transfer can't resume - surface a plain error the caller treats
            // as a fresh failure rather than the resumable TransferInterrupted.
            manifest
              ? new Error("Connection lost — multi-file transfers can't resume. Please start again.")
              : new TransferInterrupted(writtenBytes, meta, sink),
          ),
        );
    };

    data.addEventListener("message", onMessage);
    data.addEventListener("close", onChannelLost, { once: true });
    data.addEventListener("error", onChannelLost, { once: true });

    // Only now - listener attached, destination open - is it safe for the
    // sender to start pushing bytes. Multi-item is not resumable, so it always
    // starts fresh.
    control.send(
      resuming && !manifest
        ? { type: "resume-request", transferId: meta.transferId, fromOffset: writtenBytes }
        : { type: "receiver-ready", transferId: meta.transferId },
    );

    onProgress({ receivedBytes: writtenBytes, totalBytes });
  });
}

function waitForMeta(control: BufferedControlChannel): Promise<TransferMeta> {
  // Deliberately does not acknowledge - the ack goes out only once the
  // destination exists and the data listener is live.
  return control.waitFor((m) => m.type === "transfer-meta").then((m) => {
    const meta = m as Extract<typeof m, { type: "transfer-meta" }>;
    return {
      transferId: meta.transferId,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      manifest: meta.manifest,
    };
  });
}

/**
 * The sender's whole-file digest, or null if it didn't send one.
 *
 * It travels on the control channel and the sentinel on the data channel, and
 * SCTP does not order across channels - so it may land either side of
 * completion. The buffered control channel means an early one is still there
 * to be read, and this bounded wait covers a late one without hanging the
 * transfer if the peer is an older build that never sends it.
 */
async function waitForDigest(
  control: BufferedControlChannel,
  transferId: string,
): Promise<string | null> {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(new Error("no digest")), 5_000);
  try {
    const message = await control.waitFor(
      (m) => m.type === "file-digest" && m.transferId === transferId,
      giveUp.signal,
    );
    return message.type === "file-digest" ? message.sha256 : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
