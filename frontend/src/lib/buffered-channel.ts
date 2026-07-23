import type { ControlMessage } from "./protocol";

/**
 * A DataChannel does not buffer for a listener that has not been attached yet:
 * anything delivered before `addEventListener("message")` runs is dropped on
 * the floor. On the control channel that is a live race - both peers finish
 * negotiation at slightly different moments, and on a resume the receiver can
 * fire `resume-request` before the sender has begun listening for it, leaving
 * the sender waiting forever on an ack that already came and went.
 *
 * This wrapper attaches its listener the instant the channel exists and queues
 * every message, so a consumer that starts waiting later still sees them.
 */
export class BufferedControlChannel {
  private queue: ControlMessage[] = [];
  private waiters: { predicate: (m: ControlMessage) => boolean; resolve: (m: ControlMessage) => void }[] = [];

  readonly channel: RTCDataChannel;

  constructor(channel: RTCDataChannel) {
    this.channel = channel;
    channel.addEventListener("message", (ev: MessageEvent) => {
      let message: ControlMessage;
      try {
        message = JSON.parse(ev.data as string) as ControlMessage;
      } catch {
        return; // ignore malformed frames rather than tearing down the transfer
      }

      const index = this.waiters.findIndex((w) => w.predicate(message));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        waiter.resolve(message);
      } else {
        this.queue.push(message);
      }
    });
  }

  send(message: ControlMessage): void {
    this.channel.send(JSON.stringify(message));
  }

  /**
   * Resolves with the first message matching `predicate`, checking already
   * queued messages before waiting for new ones.
   *
   * `signal` lets callers abandon the wait when the underlying connection dies
   * - otherwise a peer that disappears mid-handshake hangs this promise
   * forever with no error surfaced anywhere.
   */
  waitFor(predicate: (m: ControlMessage) => boolean, signal?: AbortSignal): Promise<ControlMessage> {
    const queued = this.queue.findIndex(predicate);
    if (queued >= 0) {
      const [message] = this.queue.splice(queued, 1);
      return Promise.resolve(message);
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      this.waiters.push(waiter);

      if (signal) {
        if (signal.aborted) {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            this.waiters = this.waiters.filter((w) => w !== waiter);
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }
    });
  }
}
