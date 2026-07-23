import { io, type Socket } from "socket.io-client";
import type { PeerRole, ServerErrorCode, SignalKind } from "./protocol";

type Listener<T> = (payload: T) => void;

interface EventMap {
  created: { code: string; token: string; expiresInSec: number };
  waiting: void;
  paired: { peerRole: PeerRole };
  signal: { kind: SignalKind; data: unknown };
  "peer-left": void;
  error: { code: ServerErrorCode | "NETWORK"; message: string };
  "socket-state": { state: "connecting" | "open" | "closed" };
}

/**
 * Thin wrapper over the signaling socket.
 *
 * socket.io handles the reconnect/backoff loop itself; the job here is to
 * re-establish the *session* on top of it. On every reconnect the client
 * re-issues `rejoin` with the same code, which is what allows a transfer to
 * survive a dropped connection (or a free-tier server cold start) rather than
 * forcing the pair to start over with a new code.
 */
export class SignalingClient {
  private socket: Socket | null = null;
  private listeners: { [K in keyof EventMap]?: Listener<EventMap[K]>[] } = {};
  private activeSession: { code: string; role: PeerRole } | null = null;

  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  on<K extends keyof EventMap>(event: K, listener: Listener<EventMap[K]>): () => void {
    (this.listeners[event] ??= []).push(listener as never);
    return () => {
      this.listeners[event] = (this.listeners[event] ?? []).filter((l) => l !== listener) as never;
    };
  }

  private emit<K extends keyof EventMap>(event: K, payload: EventMap[K]): void {
    for (const l of this.listeners[event] ?? []) (l as Listener<EventMap[K]>)(payload);
  }

  connect(): Promise<void> {
    this.emit("socket-state", { state: "connecting" });

    return new Promise((resolve, reject) => {
      const socket = io(this.url, {
        transports: ["websocket"],
        reconnection: true,
        reconnectionDelay: 2000,
        reconnectionDelayMax: 30000,
      });
      this.socket = socket;

      socket.on("connect", () => {
        this.emit("socket-state", { state: "open" });
        // A reconnect lands here too. Re-claim our role on the same code so
        // the peer can find us again and the transfer can resume.
        if (this.activeSession) {
          socket.emit("rejoin", this.activeSession, (res: { type: string } | undefined) =>
            this.handleAck(res),
          );
        }
        resolve();
      });

      socket.on("disconnect", () => this.emit("socket-state", { state: "closed" }));

      socket.on("connect_error", (err: Error) => {
        this.emit("socket-state", { state: "closed" });
        reject(new Error(`Could not reach the signaling server: ${err.message}`));
      });

      socket.on("paired", (msg: { peerRole: PeerRole }) => this.emit("paired", { peerRole: msg.peerRole }));
      socket.on("waiting", () => this.emit("waiting", undefined));
      socket.on("peer-left", () => this.emit("peer-left", undefined));
      socket.on("signal", (msg: { kind: SignalKind; data: unknown }) =>
        this.emit("signal", { kind: msg.kind, data: msg.data }),
      );
      socket.on("error-message", (msg: { code: ServerErrorCode; message: string }) =>
        this.emit("error", { code: msg.code, message: msg.message }),
      );
    });
  }

  private handleAck(res: { type: string; [k: string]: unknown } | undefined): void {
    if (!res) return;
    if (res.type === "error") {
      this.emit("error", {
        code: res.code as ServerErrorCode,
        message: res.message as string,
      });
      return;
    }
    if (res.type === "created") {
      this.emit("created", {
        code: res.code as string,
        token: res.token as string,
        expiresInSec: res.expiresInSec as number,
      });
      return;
    }
    if (res.type === "paired") {
      this.emit("paired", { peerRole: res.peerRole as PeerRole });
      return;
    }
    if (res.type === "waiting") this.emit("waiting", undefined);
  }

  /**
   * Exchanges a share-link token for its pairing code.
   *
   * Resolves to null when the link is unknown or expired, which is the normal
   * outcome for an old link rather than an error worth throwing over.
   */
  resolveToken(token: string): Promise<string | null> {
    return new Promise((resolve) => {
      if (!this.socket) {
        resolve(null);
        return;
      }
      this.socket.emit("resolve", { token }, (res: { type: string; code?: string } | undefined) => {
        resolve(res?.type === "resolved" ? (res.code ?? null) : null);
      });
    });
  }

  createCode(): void {
    this.socket?.emit("create", {}, (res: { type: string } | undefined) => this.handleAck(res));
  }

  join(code: string, role: PeerRole): void {
    this.activeSession = { code, role };
    this.socket?.emit("join", { code, role }, (res: { type: string } | undefined) => this.handleAck(res));
  }

  /**
   * Re-claims our role on the same code, prompting the server to re-emit
   * `paired` to both peers.
   *
   * Needed because a WebRTC connection can die while the signaling socket
   * stays perfectly healthy - the server has no idea anything went wrong and
   * would never re-pair us on its own. This is what lets a transfer resume
   * after the DataChannel drops rather than only after a socket drop.
   */
  rejoin(): void {
    if (!this.activeSession) return;
    this.socket?.emit("rejoin", this.activeSession, (res: { type: string } | undefined) =>
      this.handleAck(res),
    );
  }

  sendSignal(code: string, kind: SignalKind, data: unknown): void {
    this.socket?.emit("signal", { code, kind, data });
  }

  leave(): void {
    if (this.activeSession) this.socket?.emit("leave");
    this.activeSession = null;
  }

  close(): void {
    this.activeSession = null;
    this.socket?.close();
    this.socket = null;
  }
}
