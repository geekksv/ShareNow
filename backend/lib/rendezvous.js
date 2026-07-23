// In-memory pairing-code registry. Holds nothing but two socket ids per code:
// no file data ever reaches this process, which is the whole premise of the
// zero-cost hosting model.

import { randomInt } from "node:crypto";

const UNCLAIMED_TTL_MS = 5 * 60 * 1000; // 5 min before anyone joins
const PAIRED_TTL_MS = 2 * 60 * 60 * 1000; // 2 h sliding window once paired
const SWEEP_INTERVAL_MS = 30 * 1000;

/**
 * Alphabet for share-link tokens. No 0/o/1/l/i - these get read aloud and
 * retyped, and the ambiguous glyphs are the ones people get wrong.
 */
const TOKEN_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const TOKEN_LENGTH = 9;

/**
 * Tokens are crypto-random, not Math.random.
 *
 * A share link is the whole secret - anyone holding it can claim the transfer -
 * so a predictable PRNG would let an attacker who has seen a few tokens derive
 * others. 31^9 is about 2.6e13, far beyond guessing, but only if the values
 * are genuinely unpredictable.
 */
function randomToken() {
  let out = "";
  for (let i = 0; i < TOKEN_LENGTH; i++) out += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)];
  return out;
}

/** @typedef {"sender" | "receiver"} PeerRole */

export class RendezvousStore {
  /** @type {Map<string, {code: string, sockets: Record<string, string|undefined>, createdAt: number, pairedAt: number|null, lastActivity: number}>} */
  #rooms = new Map();
  /** @type {Map<string, string>} share-link token -> pairing code */
  #tokens = new Map();

  /**
   * @param {(socketId: string) => boolean} isAlive  liveness probe for an
   *   existing socket id. Injected because the store itself has no handle on
   *   the socket.io server; without it a stale id from a half-closed
   *   connection would lock its role out with CODE_TAKEN forever, and the
   *   peer could never rejoin after a drop.
   */
  constructor(isAlive = () => false) {
    this.isAlive = isAlive;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /**
   * Issues a room with two ways in: a 6-digit code to read aloud or type, and
   * a longer token for a share link.
   *
   * They are deliberately different lengths. The 6-digit code has to be
   * hand-typed so it stays short, and is protected by rate limiting plus a
   * 5-minute TTL. A link gets pasted into chat apps and can leak, so it uses a
   * token large enough that guessing is hopeless on its own.
   *
   * @returns {{code: string, token: string}}
   */
  createRoom() {
    let code;
    // Retry on collision rather than trusting randomness - with a 1M space and
    // concurrent users, duplicates are rare but would silently cross-wire two
    // unrelated transfers.
    do {
      code = String(100000 + randomInt(900000));
    } while (this.#rooms.has(code));

    let token;
    do {
      token = randomToken();
    } while (this.#tokens.has(token));

    this.#rooms.set(code, {
      code,
      token,
      sockets: {},
      createdAt: Date.now(),
      pairedAt: null,
      lastActivity: Date.now(),
    });
    this.#tokens.set(token, code);
    return { code, token };
  }

  /** Share-link token to pairing code, or null if unknown/expired. */
  resolveToken(token) {
    const code = this.#tokens.get(String(token ?? ""));
    if (!code || !this.#rooms.has(code)) return null;
    return code;
  }

  /**
   * Handles both the first join and a reconnect after a drop. A role
   * overwriting its own previous socket is exactly what makes resume work
   * without any special-cased server state.
   *
   * @returns {{ok: true, paired: boolean, peerSocketId: string|null} | {ok: false, error: string}}
   */
  join(code, role, socketId) {
    const room = this.#rooms.get(code);
    if (!room) return { ok: false, error: "CODE_NOT_FOUND" };

    const otherRole = role === "sender" ? "receiver" : "sender";
    const existing = room.sockets[role];

    // Room capacity is two, by construction: only "sender" and "receiver" are
    // valid keys, and a live socket already holding this role blocks a third
    // party from claiming it.
    if (existing && existing !== socketId && this.isAlive(existing)) {
      return { ok: false, error: "CODE_TAKEN" };
    }

    room.sockets[role] = socketId;
    room.lastActivity = Date.now();

    const peerSocketId = room.sockets[otherRole] ?? null;
    const paired = peerSocketId != null;
    if (paired && room.pairedAt == null) room.pairedAt = Date.now();

    return { ok: true, paired, peerSocketId };
  }

  touch(code) {
    const room = this.#rooms.get(code);
    if (room) room.lastActivity = Date.now();
  }

  getPeerSocketId(code, selfRole) {
    const room = this.#rooms.get(code);
    if (!room) return null;
    const otherRole = selfRole === "sender" ? "receiver" : "sender";
    return room.sockets[otherRole] ?? null;
  }

  leave(code, role) {
    const room = this.#rooms.get(code);
    if (!room) return;
    delete room.sockets[role];
    if (!room.sockets.sender && !room.sockets.receiver) this.#deleteRoom(code);
  }

  /** Single removal path, so the token index can never outlive its room. */
  #deleteRoom(code) {
    const room = this.#rooms.get(code);
    if (!room) return;
    this.#rooms.delete(code);
    if (room.token) this.#tokens.delete(room.token);
  }

  has(code) {
    return this.#rooms.has(code);
  }

  get size() {
    return this.#rooms.size;
  }

  sweep() {
    const now = Date.now();
    for (const [code, room] of this.#rooms) {
      const ttl = room.pairedAt != null ? PAIRED_TTL_MS : UNCLAIMED_TTL_MS;
      if (now - room.lastActivity > ttl) this.#deleteRoom(code);
    }
  }

  dispose() {
    clearInterval(this.sweepTimer);
  }
}
