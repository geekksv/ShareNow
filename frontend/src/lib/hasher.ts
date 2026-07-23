/**
 * Main-thread handle on the hashing worker.
 *
 * Fire-and-forget `update`, awaited `digest`. Chunks are copied and
 * transferred, so the caller's buffer stays usable.
 */
export class StreamingHasher {
  private readonly worker: Worker;
  private readonly id: string;

  constructor() {
    this.worker = new Worker(new URL("../workers/hash.worker.ts", import.meta.url), {
      type: "module",
    });
    this.id = crypto.randomUUID();
    this.worker.postMessage({ type: "init", id: this.id });
  }

  update(chunk: Uint8Array): void {
    const copy = new Uint8Array(chunk);
    this.worker.postMessage({ type: "update", id: this.id, chunk: copy.buffer }, [copy.buffer]);
  }

  digest(): Promise<string> {
    return new Promise((resolve) => {
      const onMessage = (event: MessageEvent) => {
        if (event.data?.type === "digest" && event.data.id === this.id) {
          this.worker.removeEventListener("message", onMessage);
          resolve(event.data.hex as string);
        }
      };
      this.worker.addEventListener("message", onMessage);
      this.worker.postMessage({ type: "digest", id: this.id });
    });
  }

  close(): void {
    this.worker.terminate();
  }
}

/**
 * A short code derived from both peers' DTLS certificate fingerprints.
 *
 * The signaling server relays SDP, and SDP carries those fingerprints. A
 * compromised server could substitute its own and sit in the middle: both
 * browsers would still negotiate DTLS successfully and both would still report
 * "encrypted", because each one is encrypted *to the attacker*. Nothing in the
 * transport can detect that on its own.
 *
 * Comparing this code out of band is what closes it. The fingerprints are
 * sorted before hashing so both sides derive the same value regardless of role.
 */
export async function safetyCode(pc: RTCPeerConnection): Promise<string | null> {
  let stats: RTCStatsReport;
  try {
    stats = await pc.getStats();
  } catch {
    return null;
  }

  const fingerprints: string[] = [];
  stats.forEach((report: Record<string, unknown>) => {
    if (report.type === "certificate" && typeof report.fingerprint === "string") {
      fingerprints.push(report.fingerprint);
    }
  });

  // Both ends are needed; one alone proves nothing about who is on the far side.
  if (fingerprints.length < 2) return null;

  const material = new TextEncoder().encode(fingerprints.sort().join("|"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
  const value = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(value % 100000).padStart(5, "0");
}
