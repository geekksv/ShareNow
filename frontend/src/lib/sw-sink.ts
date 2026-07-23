import type { FileSink, SinkRequest } from "./file-sink";

/**
 * Streams received bytes into a browser download through our own Service
 * Worker (`public/sw.js`), which is how Firefox and Safari receive large files
 * without buffering them in memory.
 *
 * Not resumable, and that is a platform fact rather than a shortcut: once a
 * download ends the browser owns the partial file and no API can reopen or
 * append to it. The receive card says so up front instead of letting someone
 * find out an hour into a transfer.
 */
export class ServiceWorkerSink implements FileSink {
  readonly resumable = false;
  readonly destination = "downloads" as const;

  private readonly id: string;
  private readonly worker: ServiceWorker;
  private readonly iframe: HTMLIFrameElement;
  /** Resolved by the worker's `pull`; lets disk write speed pace us. */
  private ready: (() => void) | null = null;
  private inFlight = 0;
  private cancelled = false;

  private constructor(id: string, worker: ServiceWorker, iframe: HTMLIFrameElement) {
    this.id = id;
    this.worker = worker;
    this.iframe = iframe;

    navigator.serviceWorker.addEventListener("message", this.onWorkerMessage);
  }

  private onWorkerMessage = (event: MessageEvent) => {
    const message = event.data;
    if (!message || message.id !== this.id) return;
    if (message.type === "download-ready") {
      this.ready?.();
      this.ready = null;
    } else if (message.type === "download-cancelled") {
      this.cancelled = true;
      this.ready?.();
      this.ready = null;
    }
  };

  static async open(request: SinkRequest): Promise<ServiceWorkerSink> {
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;

    const worker = registration.active ?? navigator.serviceWorker.controller;
    if (!worker) throw new Error("Download worker unavailable — try reloading the page.");

    const id = crypto.randomUUID().replace(/-/g, "");

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Download worker did not respond.")), 10_000);
      const onRegistered = (event: MessageEvent) => {
        if (event.data?.type === "download-registered" && event.data.id === id) {
          clearTimeout(timer);
          navigator.serviceWorker.removeEventListener("message", onRegistered);
          resolve();
        }
      };
      navigator.serviceWorker.addEventListener("message", onRegistered);
      worker.postMessage({
        type: "download-init",
        id,
        fileName: request.fileName,
        fileSize: request.fileSize,
      });
    });

    // A hidden iframe rather than an anchor click: navigating an iframe to the
    // download URL starts the download without needing a user gesture, which
    // we no longer have by the time the sender's metadata arrives.
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    iframe.src = `/__download/${id}`;
    document.body.appendChild(iframe);

    return new ServiceWorkerSink(id, worker, iframe);
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.cancelled) throw new Error("The download was cancelled.");

    // Copy: postMessage is asynchronous and the caller reuses its buffer.
    const copy = new Uint8Array(chunk);
    this.worker.postMessage({ type: "download-chunk", id: this.id, chunk: copy.buffer }, [
      copy.buffer,
    ]);

    // Let the worker drain every few MB. Waiting on every chunk would
    // serialise the transfer on message round-trips.
    this.inFlight += chunk.byteLength;
    if (this.inFlight >= 8 * 1024 * 1024) {
      this.inFlight = 0;
      await new Promise<void>((resolve) => {
        this.ready = resolve;
        setTimeout(resolve, 2_000); // don't wedge if no pull arrives
      });
    }
  }

  async close(): Promise<void> {
    this.worker.postMessage({ type: "download-end", id: this.id });
    this.cleanup();
  }

  async abort(): Promise<void> {
    this.worker.postMessage({ type: "download-abort", id: this.id });
    this.cleanup();
  }

  private cleanup(): void {
    navigator.serviceWorker.removeEventListener("message", this.onWorkerMessage);
    // Leave the iframe briefly so the download actually starts.
    setTimeout(() => this.iframe.remove(), 5_000);
  }
}
