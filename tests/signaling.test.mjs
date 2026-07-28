// Signaling protocol tests. No browser: these drive the real server over a
// real socket.io client.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { io } from "socket.io-client";
import { startSignalingServer } from "./helpers/harness.mjs";

let server;

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const socket = io(url, { transports: ["websocket"], reconnection: false });
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
  });
}

function emit(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

function once(socket, event, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for "${event}"`)), timeoutMs);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe("signaling server", () => {
  before(async () => {
    server = await startSignalingServer();
  });

  after(async () => {
    await server?.stop();
  });

  it("answers the health check", async () => {
    const res = await fetch(`${server.url}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  });

  it("issues a 6-digit pairing code", async () => {
    const socket = await connectClient(server.url);
    try {
      const res = await emit(socket, "create", {});
      assert.equal(res.type, "created");
      assert.match(res.code, /^\d{6}$/);
      assert.ok(res.expiresInSec > 0);
    } finally {
      socket.close();
    }
  });

  it("pairs two peers on the same code and notifies both", async () => {
    const sender = await connectClient(server.url);
    const receiver = await connectClient(server.url);
    try {
      const { code } = await emit(sender, "create", {});

      const waiting = await emit(sender, "join", { code, role: "sender" });
      assert.equal(waiting.type, "waiting", "first peer should be told to wait");

      const senderPaired = once(sender, "paired");
      const receiverAck = await emit(receiver, "join", { code, role: "receiver" });

      assert.equal(receiverAck.type, "paired");
      assert.equal(receiverAck.peerRole, "sender");
      assert.equal((await senderPaired).peerRole, "receiver");
    } finally {
      sender.close();
      receiver.close();
    }
  });

  it("relays offer, answer and ICE candidates to the other peer only", async () => {
    const sender = await connectClient(server.url);
    const receiver = await connectClient(server.url);
    try {
      const { code } = await emit(sender, "create", {});
      await emit(sender, "join", { code, role: "sender" });
      await emit(receiver, "join", { code, role: "receiver" });

      const gotOffer = once(receiver, "signal");
      sender.emit("signal", { code, kind: "offer", data: { sdp: "fake-offer" } });
      const offer = await gotOffer;
      assert.equal(offer.kind, "offer");
      assert.deepEqual(offer.data, { sdp: "fake-offer" });

      const gotAnswer = once(sender, "signal");
      receiver.emit("signal", { code, kind: "answer", data: { sdp: "fake-answer" } });
      assert.equal((await gotAnswer).kind, "answer");

      const gotCandidate = once(receiver, "signal");
      sender.emit("signal", { code, kind: "ice-candidate", data: { candidate: "x" } });
      assert.equal((await gotCandidate).kind, "ice-candidate");
    } finally {
      sender.close();
      receiver.close();
    }
  });

  it("rejects an unknown pairing code", async () => {
    const socket = await connectClient(server.url);
    try {
      const res = await emit(socket, "join", { code: "999999", role: "receiver" });
      assert.equal(res.type, "error");
      assert.equal(res.code, "CODE_NOT_FOUND");
      assert.match(res.message, /999999/);
    } finally {
      socket.close();
    }
  });

  it("refuses a third peer trying to take an occupied role", async () => {
    const sender = await connectClient(server.url);
    const receiver = await connectClient(server.url);
    const intruder = await connectClient(server.url);
    try {
      const { code } = await emit(sender, "create", {});
      await emit(sender, "join", { code, role: "sender" });
      await emit(receiver, "join", { code, role: "receiver" });

      const res = await emit(intruder, "join", { code, role: "receiver" });
      assert.equal(res.type, "error");
      assert.equal(res.code, "CODE_TAKEN", "a live role must not be hijackable");
    } finally {
      sender.close();
      receiver.close();
      intruder.close();
    }
  });

  it("tells the surviving peer when the other disconnects", async () => {
    const sender = await connectClient(server.url);
    const receiver = await connectClient(server.url);
    try {
      const { code } = await emit(sender, "create", {});
      await emit(sender, "join", { code, role: "sender" });
      await emit(receiver, "join", { code, role: "receiver" });

      const left = once(sender, "peer-left");
      receiver.close();
      await left;
    } finally {
      sender.close();
      receiver.close();
    }
  });

  it("lets a dropped peer rejoin the same code and re-pair", async () => {
    // This is the whole server-side cost of resume: the room outlives a
    // disconnect, so the peer can come back to the same code.
    const sender = await connectClient(server.url);
    let receiver = await connectClient(server.url);
    try {
      const { code } = await emit(sender, "create", {});
      await emit(sender, "join", { code, role: "sender" });
      await emit(receiver, "join", { code, role: "receiver" });

      // Arm the listener before closing, or the notification races past it.
      const left = once(sender, "peer-left");
      receiver.close();
      await left;

      receiver = await connectClient(server.url);
      const rePaired = once(sender, "paired");
      const res = await emit(receiver, "rejoin", { code, role: "receiver" });

      assert.equal(res.type, "paired", "rejoin should re-pair, not error");
      await rePaired;
    } finally {
      sender.close();
      receiver.close();
    }
  });

  it("rate-limits code creation per IP", async () => {
    // Needs its own server: the shared one runs with the limit raised, since
    // every test client comes from 127.0.0.1 and would otherwise starve later
    // tests of codes. Here the production defaults apply - 5 burst, then ~1 per
    // 12s - so the 6th immediate request must be refused. Without this a 1M-key
    // code space is trivially enumerable.
    const strict = await startSignalingServer({
      env: { CREATE_RATE_BURST: "5", CREATE_RATE_PER_MIN: "5" },
    });
    const socket = await connectClient(strict.url);
    try {
      const results = [];
      for (let i = 0; i < 8; i++) results.push(await emit(socket, "create", {}));

      const created = results.filter((r) => r.type === "created").length;
      const limited = results.filter((r) => r.code === "RATE_LIMITED").length;

      assert.equal(created, 5, `expected exactly the burst of 5, got ${created}`);
      assert.equal(limited, 3, `expected the remaining 3 to be refused, got ${limited}`);
    } finally {
      socket.close();
      await strict.stop();
    }
  });

  it("refuses a WebSocket handshake from an origin outside ALLOWED_ORIGINS", async () => {
    // socket.io's `cors` option does NOT cover this: CORS governs HTTP, and
    // browsers never apply it to WebSocket handshakes - which is the only
    // transport this client uses. Against a cors-only configuration a
    // disallowed origin connected happily, so this test is what keeps the
    // allowRequest check in place and the DEPLOY.md claim honest.
    const allowed = "https://allowed.example";
    const guarded = await startSignalingServer({ allowedOrigins: allowed });

    const connectFrom = (origin) =>
      new Promise((resolve) => {
        const socket = io(guarded.url, {
          transports: ["websocket"],
          reconnection: false,
          extraHeaders: { Origin: origin },
        });
        const timer = setTimeout(() => {
          socket.close();
          resolve("timeout");
        }, 8000);
        socket.once("connect", () => {
          clearTimeout(timer);
          socket.close();
          resolve("connected");
        });
        socket.once("connect_error", () => {
          clearTimeout(timer);
          socket.close();
          resolve("refused");
        });
      });

    try {
      assert.equal(await connectFrom(allowed), "connected", "the allowed origin must get through");
      assert.equal(
        await connectFrom("https://evil.example"),
        "refused",
        "a disallowed origin must be refused - otherwise ALLOWED_ORIGINS is decorative",
      );
    } finally {
      await guarded.stop();
    }
  });

  it("ignores malformed frames instead of crashing", async () => {
    const socket = await connectClient(server.url);
    try {
      socket.emit("join", { code: "abc", role: "receiver" });
      socket.emit("signal", { nonsense: true });
      socket.emit("join", null);

      // Still responsive afterwards.
      const res = await emit(socket, "ping-server", {});
      assert.equal(res.type, "pong");
    } finally {
      socket.close();
    }
  });
});

describe("runtime config endpoint", () => {
  it("omits iceServers when no TURN is configured", async () => {
    const s = await startSignalingServer();
    try {
      const res = await fetch(`${s.url}/config.json`);
      assert.equal(res.status, 200);
      const cfg = await res.json();
      assert.equal(cfg.signalingUrl, "");
      assert.equal(cfg.iceServers, undefined, "no relay unless one is configured");
    } finally {
      await s.stop();
    }
  });

  it("builds ICE servers from TURN_USERNAME / TURN_CREDENTIAL, credentials never in the repo", async () => {
    const s = await startSignalingServer({
      env: { TURN_USERNAME: "u-abc123", TURN_CREDENTIAL: "c-secret456" },
    });
    try {
      const cfg = await (await fetch(`${s.url}/config.json`)).json();
      assert.ok(Array.isArray(cfg.iceServers) && cfg.iceServers.length > 0, "iceServers should be present");

      const turns = cfg.iceServers.filter((x) => /^turns?:/.test(String(x.urls)));
      assert.ok(turns.length >= 1, "should include TURN entries");
      assert.ok(
        turns.every((x) => x.username === "u-abc123" && x.credential === "c-secret456"),
        "every TURN entry should carry the configured credentials",
      );
      assert.ok(
        cfg.iceServers.some((x) => /^stun:/.test(String(x.urls))),
        "STUN must still be offered so direct connections take the fast path",
      );
      assert.ok(
        cfg.iceServers.some((x) => String(x.urls).startsWith("turns:")),
        "the TLS relay port (turns:) is what punches through strict firewalls",
      );
    } finally {
      await s.stop();
    }
  });

  it("serves ICE_SERVERS JSON verbatim, taking precedence over the TURN_* convenience", async () => {
    const custom = [{ urls: "turn:relay.example.net:3478", username: "x", credential: "y" }];
    const s = await startSignalingServer({
      env: { ICE_SERVERS: JSON.stringify(custom), TURN_USERNAME: "ignored", TURN_CREDENTIAL: "ignored" },
    });
    try {
      const cfg = await (await fetch(`${s.url}/config.json`)).json();
      assert.deepEqual(cfg.iceServers, custom);
    } finally {
      await s.stop();
    }
  });

  it("ignores malformed ICE_SERVERS and falls through to TURN_*", async () => {
    const s = await startSignalingServer({
      env: { ICE_SERVERS: "{ not json", TURN_USERNAME: "u", TURN_CREDENTIAL: "c" },
    });
    try {
      const cfg = await (await fetch(`${s.url}/config.json`)).json();
      assert.ok(
        cfg.iceServers?.some((x) => x.username === "u" && x.credential === "c"),
        "bad JSON should not wipe out a usable TURN fallback",
      );
    } finally {
      await s.stop();
    }
  });
});
