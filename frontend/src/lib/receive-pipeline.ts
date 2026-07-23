import { TRANSFER_COMPLETE_SENTINEL, WRITE_BATCH_SIZE, decodeCancel } from "./protocol";
import type { BufferedControlChannel } from "./buffered-channel";
import { TransferCancelled } from "./send-pipeline";

export interface ReceiveProgress {
  receivedBytes: number;
  totalBytes: number;
}

export interface TransferMeta {
  transferId: string;
  fileName: string;
  fileSize: number;
}

/**
 * Prompts the user for a save location. Must return the *handle*, not just a
 * writable: resuming after a drop requires reopening the same file, and a
 * FileSystemWritableFileStream cannot be revived once closed.
 */
export type RequestDestination = (meta: TransferMeta) => Promise<FileSystemFileHandle>;

/** Thrown when the channel dies mid-transfer with bytes already committed. */
export class TransferInterrupted extends Error {
  readonly bytesWritten: number;
  readonly meta: TransferMeta;
  readonly handle: FileSystemFileHandle;

  constructor(bytesWritten: number, meta: TransferMeta, handle: FileSystemFileHandle) {
    super("Connection lost mid-transfer.");
    this.name = "TransferInterrupted";
    this.bytesWritten = bytesWritten;
    this.meta = meta;
    this.handle = handle;
  }
}

export interface ReceiveOptions {
  /** Carried over from an interrupted attempt to continue where it stopped. */
  resume?: { fromOffset: number; handle: FileSystemFileHandle };
}

/**
 * Streams incoming chunks straight to disk. Nothing is accumulated beyond one
 * write batch, which is what keeps a 100GB receive within a few MB of RAM.
 */
export async function receiveFile(
  control: BufferedControlChannel,
  data: RTCDataChannel,
  requestDestination: RequestDestination,
  onProgress: (progress: ReceiveProgress) => void,
  options: ReceiveOptions = {},
): Promise<void> {
  // Always consumed, including on resume: the sender re-announces the file on
  // every attempt, and leaving it unread would strand it in the queue.
  const meta = await waitForMeta(control);

  const resuming = options.resume;
  let handle: FileSystemFileHandle;
  let writable: FileSystemWritableFileStream;
  let writtenBytes: number;

  if (resuming) {
    handle = resuming.handle;
    writtenBytes = resuming.fromOffset;
    // keepExistingData defaults to FALSE, which truncates the file to zero.
    // Omitting it here would silently destroy every byte already received -
    // the exact data this resume exists to preserve.
    writable = await handle.createWritable({ keepExistingData: true });
    await writable.seek(writtenBytes);
  } else {
    handle = await requestDestination(meta);
    writtenBytes = 0;
    writable = await handle.createWritable();
  }

  await new Promise<void>((resolve, reject) => {
    let writeQueue: Promise<void> = Promise.resolve();
    let sawSentinel = false;
    let settled = false;

    // Arriving chunks are coalesced into one write per WRITE_BATCH_SIZE.
    // `writtenBytes` only advances once a write resolves, so a resume offset
    // always describes bytes genuinely on disk rather than bytes merely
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
          // One write in flight at a time - FileSystemWritableFileStream
          // permits no more.
          await writable.write(merged);
          writtenBytes += total;
          onProgress({ receivedBytes: writtenBytes, totalBytes: meta.fileSize });
        })
        .catch(reject);
    };

    const onMessage = (ev: MessageEvent<ArrayBuffer | string>) => {
      if (ev.data === TRANSFER_COMPLETE_SENTINEL) {
        sawSentinel = true;
        flush();
        writeQueue
          .then(() => writable.close())
          .then(() => {
            settled = true;
            resolve();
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
          .then(() => writable.close())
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
      // Commit whatever arrived before the drop. FSA writes land in a swap file
      // and only move into the real file on close(), so skipping this discards
      // exactly the bytes a resume would build on.
      flush();
      writeQueue
        .then(() => writable.close())
        .catch(() => {})
        .then(() => reject(new TransferInterrupted(writtenBytes, meta, handle)));
    };

    data.addEventListener("message", onMessage);
    data.addEventListener("close", onChannelLost, { once: true });
    data.addEventListener("error", onChannelLost, { once: true });

    // Only now - listener attached, destination open - is it safe for the
    // sender to start pushing bytes.
    control.send(
      resuming
        ? { type: "resume-request", transferId: meta.transferId, fromOffset: writtenBytes }
        : { type: "receiver-ready", transferId: meta.transferId },
    );

    onProgress({ receivedBytes: writtenBytes, totalBytes: meta.fileSize });
  });
}

function waitForMeta(control: BufferedControlChannel): Promise<TransferMeta> {
  // Deliberately does not acknowledge - the ack goes out only once the
  // destination exists and the data listener is live.
  return control.waitFor((m) => m.type === "transfer-meta").then((m) => {
    const meta = m as Extract<typeof m, { type: "transfer-meta" }>;
    return { transferId: meta.transferId, fileName: meta.fileName, fileSize: meta.fileSize };
  });
}
