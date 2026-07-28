import { Zip, ZipPassThrough } from "fflate";
import type { FileSink } from "./file-sink";
import type { ManifestEntry } from "./protocol";

/**
 * Bundles a back-to-back byte stream of several files into a single .zip
 * written to a FileSink.
 *
 * Store mode (ZipPassThrough = no compression) so bytes flow straight through
 * with flat memory - the same 100GB-friendly property as a single file, and
 * instant on already-compressed media where deflate would only burn CPU.
 *
 * `push()` takes arbitrary chunks and splits them at file boundaries using the
 * manifest sizes (a chunk can straddle two files), opening one zip entry per
 * file at its `path` so subfolders are recreated on extraction. The whole-set
 * integrity hash is computed elsewhere over the raw payload, independent of
 * this container.
 */
export class ZipStreamWriter {
  private readonly sink: FileSink;
  private readonly entries: ManifestEntry[];
  private readonly zip: Zip;

  private index = -1;
  private current: ZipPassThrough | null = null;
  private remaining = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private error: unknown = null;

  constructor(sink: FileSink, entries: ManifestEntry[]) {
    this.sink = sink;
    this.entries = entries;

    // fflate streams zip output through this callback as entries are pushed;
    // relay each chunk to the sink in order.
    this.zip = new Zip((err, chunk) => {
      if (err) {
        this.error = err;
        return;
      }
      const copy = chunk.slice(); // fflate may reuse its buffer
      this.writeChain = this.writeChain.then(() => this.sink.write(copy));
    });

    this.openNext();
  }

  /** Start the next entry; auto-completes any zero-byte files along the way. */
  private openNext(): void {
    this.index += 1;
    if (this.index >= this.entries.length) {
      this.current = null;
      return;
    }
    const entry = this.entries[this.index];
    // zip paths use forward slashes; normalise in case a source used "\".
    const passthrough = new ZipPassThrough(entry.path.replace(/\\/g, "/"));
    this.zip.add(passthrough);
    this.current = passthrough;
    this.remaining = entry.size;

    if (this.remaining === 0) {
      passthrough.push(new Uint8Array(0), true);
      this.openNext();
    }
  }

  /**
   * Feed raw payload bytes. Returns the sink write chain so the caller can
   * await it for backpressure - otherwise a fast peer could outrun a slow sink
   * (e.g. the Service Worker download) and grow the queue unbounded.
   */
  write(chunk: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (!this.current) break; // more bytes than the manifest declared - ignore
      const take = Math.min(this.remaining, chunk.byteLength - offset);
      const slice = chunk.subarray(offset, offset + take);
      this.remaining -= take;
      offset += take;
      // final=true closes this entry when its last byte lands.
      this.current.push(slice, this.remaining === 0);
      if (this.remaining === 0) this.openNext();
    }
    return this.writeChain;
  }

  async close(): Promise<void> {
    // Any trailing zero-byte files (with no bytes to trigger openNext) still
    // need their empty entries emitted before the archive is finalised.
    while (this.current) this.openNext();
    this.zip.end();
    await this.writeChain;
    if (this.error) throw this.error;
    await this.sink.close();
  }

  async abort(): Promise<void> {
    try {
      await this.sink.abort();
    } catch {
      // Nothing to salvage.
    }
  }
}

/** A sensible .zip name from the selected items. */
export function zipName(entries: ManifestEntry[]): string {
  // If everything sits under one top-level folder, name the zip after it.
  const top = entries[0]?.path.split("/")[0];
  if (top && entries.every((e) => e.path.split("/")[0] === top) && entries.some((e) => e.path.includes("/"))) {
    return `${top}.zip`;
  }
  return `sharenow-${entries.length}-files.zip`;
}
