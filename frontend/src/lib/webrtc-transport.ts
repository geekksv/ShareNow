import type { CancelInfo, PeerRole, SignalKind } from "./protocol";
import { encodeCancel } from "./protocol";
import { safetyCode } from "./hasher";
import type { SignalingClient } from "./signaling-client";
import { BufferedControlChannel } from "./buffered-channel";

// STUN first. Direct peer-to-peer hole-punching is what makes this app free to
// run: when it succeeds - the common case on home and mobile networks - no
// server sees a single file byte.
//
// The Open Relay Project TURN entries are a fallback for symmetric-NAT and
// restrictive-firewall cases where STUN cannot find a direct path. It is
// genuinely free with no signup, but it is a shared community pool (roughly
// 20GB/month across ALL of its free users worldwide, not per-app). Treat it as
// "unsticks a connection that would otherwise never form", never as bandwidth
// for actually relaying 100GB. A transfer that needs relaying at that scale
// should fail with a clear message rather than silently crawl.
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:openrelay.metered.ca:80" },
  { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
  {
    urls: "turn:openrelay.metered.ca:443?transport=tcp",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

export interface TransportChannels {
  control: BufferedControlChannel;
  data: RTCDataChannel;
}

/** How ICE ended up routing this connection. See getConnectionKind(). */
export type ConnectionKind = "direct-local" | "direct-nat" | "relayed" | "unknown";

/**
 * One RTCPeerConnection carrying a `control` (JSON) + `data-0` (binary) channel
 * pair. The sender is always the offerer and creates both channels; the
 * receiver picks them up via `ondatachannel`.
 */
export class WebRtcTransport {
  private pc: RTCPeerConnection;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private hasRemoteDescription = false;
  private controlChannel: RTCDataChannel | null = null;
  private bufferedControl: BufferedControlChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private unsubscribers: (() => void)[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private readonly signaling: SignalingClient;
  private readonly code: string;
  private readonly role: PeerRole;

  constructor(
    signaling: SignalingClient,
    code: string,
    role: PeerRole,
    iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS,
  ) {
    this.signaling = signaling;
    this.code = code;
    this.role = role;
    this.pc = new RTCPeerConnection({ iceServers });

    this.pc.addEventListener("icecandidate", (ev) => {
      if (ev.candidate) this.signaling.sendSignal(this.code, "ice-candidate", ev.candidate.toJSON());
    });

    this.unsubscribers.push(
      this.signaling.on("signal", ({ kind, data }) => {
        void this.onSignal(kind, data);
      }),
    );
  }

  get connectionState(): RTCPeerConnectionState {
    return this.pc.connectionState;
  }

  /**
   * The largest single message this connection will carry, or null before the
   * SCTP transport exists.
   *
   * Already the negotiated minimum of both peers, so reading it needs no
   * handshake of our own. Chrome reports 262144 (256 KiB) - sending 16 KiB
   * messages here means paying 16x the per-message overhead for nothing.
   */
  get maxMessageSize(): number | null {
    return this.pc.sctp?.maxMessageSize ?? null;
  }

  /**
   * Short code derived from both DTLS fingerprints, for out-of-band
   * comparison. See safetyCode() for why this is worth showing.
   */
  getSafetyCode(): Promise<string | null> {
    return safetyCode(this.pc);
  }

  /**
   * What kind of path ICE actually selected.
   *
   * `relayed` means bytes are going through the free Open Relay TURN pool,
   * which is shared across all its users worldwide and will be slow. That is
   * the single most likely explanation for an otherwise unaccountable ~1 MB/s,
   * so the UI reports it rather than claiming a direct connection unchecked.
   */
  async getConnectionKind(): Promise<ConnectionKind> {
    let stats: RTCStatsReport;
    try {
      stats = await this.pc.getStats();
    } catch {
      return "unknown";
    }

    const byId = new Map<string, Record<string, unknown>>();
    let selected: Record<string, unknown> | null = null;

    stats.forEach((report: Record<string, unknown>) => {
      byId.set(report.id as string, report);
      if (
        report.type === "candidate-pair" &&
        report.state === "succeeded" &&
        (report.nominated === true || report.selected === true)
      ) {
        selected = report;
      }
    });

    if (!selected) return "unknown";
    const pair = selected as Record<string, unknown>;
    const local = byId.get(pair.localCandidateId as string);
    const remote = byId.get(pair.remoteCandidateId as string);
    const types = [local?.candidateType, remote?.candidateType];

    if (types.includes("relay")) return "relayed";
    if (types.every((t) => t === "host")) return "direct-local";
    return "direct-nat";
  }

  /**
   * Announces a deliberate stop on the *data* channel.
   *
   * Deliberately not the control channel: SCTP orders messages within a
   * channel but never across two, so a cancel sent on `control` races the
   * `close` event on `data` and routinely loses - leaving the peer to treat an
   * intentional cancel as a network fault. Same reasoning as the completion
   * sentinel. Must be called before the transport is torn down, and must not
   * throw if the channel has already gone.
   */
  async sendCancel(info: CancelInfo, timeoutMs = 3000): Promise<void> {
    const channel = this.dataChannel;
    if (channel?.readyState !== "open") return;

    try {
      channel.send(encodeCancel(info));
    } catch {
      return; // channel died first - the close will have to speak for itself
    }

    // Closing the peer connection discards anything still queued, so the
    // cancel has to actually drain before teardown or the peer never sees it
    // and reports a network fault instead. Ordering guarantees put it behind
    // whatever chunks were already buffered, hence the wait rather than an
    // immediate close.
    const deadline = Date.now() + timeoutMs;
    while (channel.readyState === "open" && channel.bufferedAmount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  onConnectionStateChange(cb: (state: RTCPeerConnectionState) => void): () => void {
    const handler = () => cb(this.pc.connectionState);
    this.pc.addEventListener("connectionstatechange", handler);
    return () => this.pc.removeEventListener("connectionstatechange", handler);
  }

  /** Resolves once both channels are open on this side. */
  async connect(): Promise<TransportChannels> {
    if (this.role === "sender") {
      this.controlChannel = this.pc.createDataChannel("control", { ordered: true });
      // Wrapped immediately, so buffering starts before the peer can send.
      this.bufferedControl = new BufferedControlChannel(this.controlChannel);
      this.dataChannel = this.pc.createDataChannel("data-0", { ordered: true });
      this.dataChannel.binaryType = "arraybuffer";

      const opened = this.waitForChannelsOpen();
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.signaling.sendSignal(this.code, "offer", offer);
      return opened;
    }

    const opened = this.waitForChannelsOpen();
    this.pc.addEventListener("datachannel", (ev) => {
      if (ev.channel.label === "control") {
        this.controlChannel = ev.channel;
        this.bufferedControl = new BufferedControlChannel(ev.channel);
      }
      if (ev.channel.label === "data-0") {
        ev.channel.binaryType = "arraybuffer";
        this.dataChannel = ev.channel;
      }
    });
    return opened;
  }

  private waitForChannelsOpen(timeoutMs = 25_000): Promise<TransportChannels> {
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void) => {
        if (this.pollTimer) clearInterval(this.pollTimer);
        if (this.connectTimer) clearTimeout(this.connectTimer);
        this.pc.removeEventListener("connectionstatechange", onStateChange);
        fn();
      };

      const check = () => {
        if (this.closed) {
          finish(() => reject(new Error("Transport closed before the connection was established.")));
          return;
        }
        if (
          this.controlChannel?.readyState === "open" &&
          this.dataChannel?.readyState === "open" &&
          this.bufferedControl
        ) {
          const channels = { control: this.bufferedControl, data: this.dataChannel };
          finish(() => resolve(channels));
        }
      };

      // A failed ICE negotiation is terminal - reject at once rather than
      // waiting out the whole timeout. Without this the UI sat on "Connecting…"
      // forever whenever the two networks couldn't reach each other.
      const onStateChange = () => {
        if (this.pc.connectionState === "failed") {
          finish(() =>
            reject(
              new Error(
                "Couldn't connect to the other device. Your networks may be blocking a direct " +
                  "connection — try again, ideally with both devices on the same Wi-Fi.",
              ),
            ),
          );
        }
      };
      this.pc.addEventListener("connectionstatechange", onStateChange);

      // Backstop: some failures never reach state "failed" (e.g. no answer at
      // all), so cap the wait and surface the same actionable error.
      this.connectTimer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              "Connection timed out. The other device didn't finish connecting — check you're both " +
                "online and try again.",
            ),
          ),
        );
      }, timeoutMs);

      this.pollTimer = setInterval(check, 50);
    });
  }

  private async onSignal(kind: SignalKind, data: unknown): Promise<void> {
    if (this.closed) return;

    if (kind === "offer" && this.role === "receiver") {
      await this.pc.setRemoteDescription(data as RTCSessionDescriptionInit);
      this.hasRemoteDescription = true;
      await this.flushPendingCandidates();
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.signaling.sendSignal(this.code, "answer", answer);
      return;
    }

    if (kind === "answer" && this.role === "sender") {
      await this.pc.setRemoteDescription(data as RTCSessionDescriptionInit);
      this.hasRemoteDescription = true;
      await this.flushPendingCandidates();
      return;
    }

    if (kind === "ice-candidate") {
      // Candidates routinely arrive before the remote description does.
      // addIceCandidate would throw on those, so hold them and flush later -
      // dropping them costs connections on exactly the restrictive networks
      // that need every candidate they can get.
      const candidate = data as RTCIceCandidateInit;
      if (this.hasRemoteDescription) {
        await this.pc.addIceCandidate(candidate).catch(() => {});
      } else {
        this.pendingRemoteCandidates.push(candidate);
      }
    }
  }

  private async flushPendingCandidates(): Promise<void> {
    for (const candidate of this.pendingRemoteCandidates.splice(0)) {
      await this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  close(): void {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    // Unsubscribing matters as much as closing the channels: reconnect-resume
    // builds a second transport on the same SignalingClient, and a leftover
    // listener here would race the new one for every offer/answer/candidate.
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];
    this.controlChannel?.close();
    this.dataChannel?.close();
    this.pc.close();
  }
}
