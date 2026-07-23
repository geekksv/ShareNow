import type { FileSink } from "./file-sink";

/**
 * Writes into a real file the user chose, via the File System Access API.
 *
 * This is the only sink that can resume: `createWritable({keepExistingData})`
 * plus `seek()` lets a later attempt continue at an exact byte offset.
 */
export class FsaSink implements FileSink {
  readonly resumable = true;
  readonly destination = "chosen-location" as const;

  readonly handle: FileSystemFileHandle;
  private writable: FileSystemWritableFileStream;

  private constructor(handle: FileSystemFileHandle, writable: FileSystemWritableFileStream) {
    this.handle = handle;
    this.writable = writable;
  }

  /** Fresh file: truncates whatever was there. */
  static async create(handle: FileSystemFileHandle): Promise<FsaSink> {
    return new FsaSink(handle, await handle.createWritable());
  }

  /**
   * Reopen for resume.
   *
   * `keepExistingData` defaults to FALSE, which truncates the file to zero -
   * omitting it here would destroy exactly the bytes this resume exists to
   * preserve. The seek is equally load-bearing: without it the continuation
   * would overwrite from the start.
   */
  static async resume(handle: FileSystemFileHandle, fromOffset: number): Promise<FsaSink> {
    const writable = await handle.createWritable({ keepExistingData: true });
    await writable.seek(fromOffset);
    return new FsaSink(handle, writable);
  }

  /** Same file, fresh writable, positioned to continue. */
  reopen(fromOffset: number): Promise<FileSink> {
    return FsaSink.resume(this.handle, fromOffset);
  }

  write(chunk: Uint8Array): Promise<void> {
    // Cast: lib.dom types FileSystemWriteChunkType against a plain ArrayBuffer
    // view, which a Uint8Array<ArrayBufferLike> doesn't structurally satisfy
    // under TS 6. The value is a valid BufferSource at runtime.
    return this.writable.write(chunk as unknown as FileSystemWriteChunkType);
  }

  close(): Promise<void> {
    return this.writable.close();
  }

  /**
   * Closing rather than aborting is deliberate: FSA writes land in a swap file
   * and only move into the real file on close(), so calling abort() here would
   * throw away the partial data a resume is meant to build on.
   */
  async abort(): Promise<void> {
    try {
      await this.writable.close();
    } catch {
      // Already closed or the handle died with the tab. Nothing to salvage.
    }
  }
}
