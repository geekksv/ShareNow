/**
 * Where received bytes go.
 *
 * Two implementations exist because the platforms genuinely differ, not for
 * abstraction's sake:
 *
 *  - `fsa-sink` writes into a real file the user picked, at a byte offset, so
 *    an interrupted transfer can be continued. Chromium only.
 *  - `sw-sink` streams into a browser download through our own Service Worker.
 *    Works in Firefox and Safari, but a download cannot be reopened or
 *    appended to once it ends, so resume is impossible there.
 *
 * `resumable` is what the UI and the resume path key off, so the difference is
 * stated once here rather than sniffed for at every call site.
 */
export interface FileSink {
  write(chunk: Uint8Array): Promise<void>;
  /** Finish successfully. */
  close(): Promise<void>;
  /** Give up; commit whatever is already durable and release resources. */
  abort(): Promise<void>;
  /** Can an interrupted transfer continue into this destination later? */
  readonly resumable: boolean;
  /**
   * Reopen the same destination to continue at `fromOffset`.
   *
   * Required whenever `resumable` is true: `abort()` closes the underlying
   * stream to commit what arrived, so a continuation always needs a fresh
   * one rather than reusing the dead handle.
   */
  reopen?(fromOffset: number): Promise<FileSink>;
  /** For the UI: where the file will end up. */
  readonly destination: "chosen-location" | "downloads";
}

export interface SinkRequest {
  fileName: string;
  fileSize: number;
}

/** Opens a destination for an incoming file. */
export type RequestSink = (request: SinkRequest) => Promise<FileSink>;
