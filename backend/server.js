// ShareNow signaling server.
//
// This process is a matchmaker and nothing more. It exchanges a 6-digit
// pairing code and relays WebRTC SDP offers/answers and ICE candidates
// between two browsers. It never receives, buffers, or forwards a single byte
// of file data - that all travels peer-to-peer over a DataChannel - which is
// what lets the whole app run on a free hosting tier regardless of whether
// users are moving 5 MB or 100 GB.

import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import { Server } from "socket.io";
import { RendezvousStore } from "./lib/rendezvous.js";
import { TokenBucketLimiter } from "./lib/rate-limit.js";

const PORT = Number(process.env.PORT ?? 8080);

// Comma-separated allowlist for the deployed frontend origin. Empty means
// "allow any", which is fine for local dev and wrong for production.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const corsOrigin = ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : true;

/**
 * ICE servers for the browsers, assembled from the environment so no TURN
 * credential is ever committed to the repo.
 *
 * Two ways to set them, checked in order:
 *   1. ICE_SERVERS - a full JSON array, pasted verbatim (any provider).
 *   2. TURN_USERNAME + TURN_CREDENTIAL - the two secret values from a
 *      metered.ca (or compatible) TURN account. The public host defaults to
 *      metered's shared relay and can be overridden with TURN_HOST. STUN is
 *      included automatically so direct connections still take the fast path.
 *
 * Returns null when nothing is configured, in which case the frontend falls
 * back to its built-in STUN defaults (direct connections only).
 */
function iceServersFromEnv() {
  const raw = process.env.ICE_SERVERS?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      console.warn("ICE_SERVERS is not a non-empty JSON array; ignoring it.");
    } catch (err) {
      console.warn(`ICE_SERVERS is not valid JSON; ignoring it (${err.message}).`);
    }
  }

  const username = process.env.TURN_USERNAME?.trim();
  const credential = process.env.TURN_CREDENTIAL?.trim();
  if (username && credential) {
    const host = process.env.TURN_HOST?.trim() || "global.relay.metered.ca";
    return [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: `stun:${host}:80` },
      { urls: `turn:${host}:80`, username, credential },
      { urls: `turn:${host}:80?transport=tcp`, username, credential },
      { urls: `turn:${host}:443`, username, credential },
      { urls: `turns:${host}:443?transport=tcp`, username, credential },
    ];
  }

  return null;
}

// Built once at startup: the environment does not change under a running
// process, so there is nothing to re-read per request.
const ICE_SERVERS = iceServersFromEnv();
const RUNTIME_CONFIG = {
  signalingUrl: process.env.SIGNALING_URL?.trim() ?? "",
  ...(ICE_SERVERS ? { iceServers: ICE_SERVERS } : {}),
};
if (ICE_SERVERS) console.log(`serving ${ICE_SERVERS.length} ICE servers from the environment`);

const app = express();
app.use(cors({ origin: corsOrigin }));
app.get("/healthz", (_req, res) => res.type("text/plain").send("ok"));

// Serve the runtime config from the environment, ahead of the static file of
// the same name in the built frontend, so the deployed TURN credentials never
// live in the repo. In development Vite serves public/config.json instead.
app.get("/config.json", (_req, res) => {
  res.setHeader("cache-control", "no-store");
  res.json(RUNTIME_CONFIG);
});

// Optionally serve the built frontend from this same process, so a deployment
// can be a single origin: no CORS, and one URL to hand out. Skipped silently
// when frontend/dist has not been built, which is the case in development
// (Vite serves it) and in tests (a dedicated static server does).
const FRONTEND_DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "frontend", "dist");
if (existsSync(join(FRONTEND_DIST, "index.html"))) {
  app.use(express.static(FRONTEND_DIST, { setHeaders: (res) => res.setHeader("cache-control", "no-store") }));
  // SPA fallback for anything that is not a real file and not a socket.io or
  // health route.
  app.get(/^(?!\/(socket\.io|healthz)).*/, (_req, res) => {
    res.sendFile(join(FRONTEND_DIST, "index.html"));
  });
  console.log(`serving frontend from ${FRONTEND_DIST}`);
}

const httpServer = createServer(app);

/**
 * Whether a handshake from this Origin may proceed.
 *
 * socket.io's `cors` option alone enforces nothing here: CORS governs HTTP
 * requests, and browsers do not apply it to WebSocket handshakes - and this
 * client connects with `transports: ["websocket"]`. Verified by connecting
 * from a disallowed origin against the cors-only configuration: it succeeded.
 * `allowRequest` runs on the handshake for every transport, so it is the only
 * place the allowlist can actually be enforced.
 *
 * A configured allowlist requires a matching Origin, so a request without one
 * is refused. Browsers always send it for WebSocket; a non-browser client must
 * set it deliberately. An empty allowlist still means "allow any", which is
 * what local development and the test harness rely on.
 */
function originAllowed(origin) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  return typeof origin === "string" && ALLOWED_ORIGINS.includes(origin);
}

const io = new Server(httpServer, {
  cors: { origin: corsOrigin },
  allowRequest: (req, callback) => {
    const ok = originAllowed(req.headers.origin);
    callback(ok ? null : "FORBIDDEN_ORIGIN", ok);
  },
});

const store = new RendezvousStore((socketId) => io.sockets.sockets.has(socketId));

// Defaults: 5 burst, then ~1 per 12s sustained. Overridable so tests (and
// operators running behind a shared egress IP, where every user looks like one
// client) can tune it without editing code.
const CREATE_BURST = Number(process.env.CREATE_RATE_BURST ?? 5);
const CREATE_PER_MIN = Number(process.env.CREATE_RATE_PER_MIN ?? 5);
const createLimiter = new TokenBucketLimiter(CREATE_BURST, CREATE_PER_MIN / 60);

// Separate, more generous bucket: opening a share link is a legitimate repeat
// action (retries, refreshes), but it is also the enumeration surface, so it
// still needs a ceiling.
const RESOLVE_BURST = Number(process.env.RESOLVE_RATE_BURST ?? 30);
const RESOLVE_PER_MIN = Number(process.env.RESOLVE_RATE_PER_MIN ?? 60);
const resolveLimiter = new TokenBucketLimiter(RESOLVE_BURST, RESOLVE_PER_MIN / 60);

setInterval(() => {
  createLimiter.sweep(60 * 60 * 1000);
  resolveLimiter.sweep(60 * 60 * 1000);
}, 10 * 60 * 1000).unref?.();

function clientIpOf(socket) {
  const forwarded = socket.handshake.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return socket.handshake.address ?? "unknown";
}

io.on("connection", (socket) => {
  // Per-connection state. `role` is needed on disconnect, when the client is
  // already gone and can't tell us who it was.
  const state = { code: null, role: null };

  socket.on("create", (_payload, ack) => {
    if (!createLimiter.tryConsume(clientIpOf(socket))) {
      const err = {
        type: "error",
        code: "RATE_LIMITED",
        message: "Too many pairing codes requested. Try again shortly.",
      };
      if (typeof ack === "function") ack(err);
      else socket.emit("error-message", err);
      return;
    }

    const { code, token } = store.createRoom();
    const response = { type: "created", code, token, expiresInSec: 300 };
    if (typeof ack === "function") ack(response);
    else socket.emit("created", response);
  });

  // Share-link token -> pairing code. Rate limited on its own bucket: unlike
  // `create` this is the lookup an attacker would hammer to enumerate live
  // transfers, and it is cheap enough to call in a tight loop.
  socket.on("resolve", (payload, ack) => {
    if (typeof ack !== "function") return;
    if (!resolveLimiter.tryConsume(clientIpOf(socket))) {
      ack({ type: "error", code: "RATE_LIMITED", message: "Too many attempts. Try again shortly." });
      return;
    }

    const token = String(payload?.token ?? "");
    const code = /^[a-z0-9]{6,16}$/.test(token) ? store.resolveToken(token) : null;
    if (!code) {
      ack({ type: "error", code: "CODE_NOT_FOUND", message: "This link has expired or is invalid." });
      return;
    }
    ack({ type: "resolved", code });
  });

  // `join` and `rejoin` are deliberately the same handler: RendezvousStore.join
  // overwrites a role's socket id, so reconnecting after a drop needs no
  // distinct server-side path.
  // Destructures from `payload ?? {}` rather than a default parameter: a
  // default only fills in for `undefined`, so a client emitting an explicit
  // `null` would throw inside the handler and take the connection down with it.
  const handleJoin = (payload, ack) => {
    const { code, role } = payload ?? {};
    if (!/^\d{6}$/.test(String(code ?? "")) || (role !== "sender" && role !== "receiver")) {
      const err = { type: "error", code: "CODE_NOT_FOUND", message: `Could not join code ${code}.` };
      if (typeof ack === "function") ack(err);
      return;
    }

    const result = store.join(code, role, socket.id);
    if (!result.ok) {
      const err = { type: "error", code: result.error, message: `Could not join code ${code}.` };
      if (typeof ack === "function") ack(err);
      else socket.emit("error-message", err);
      return;
    }

    state.code = code;
    state.role = role;
    socket.join(code);

    if (result.paired) {
      const otherRole = role === "sender" ? "receiver" : "sender";
      const mine = { type: "paired", peerRole: otherRole };
      if (typeof ack === "function") ack(mine);
      else socket.emit("paired", mine);
      if (result.peerSocketId) {
        io.to(result.peerSocketId).emit("paired", { type: "paired", peerRole: role });
      }
    } else {
      const waiting = { type: "waiting" };
      if (typeof ack === "function") ack(waiting);
      else socket.emit("waiting", waiting);
    }
  };

  socket.on("join", handleJoin);
  socket.on("rejoin", handleJoin);

  // Relayed verbatim to the *other* peer. The server does not parse or
  // validate SDP/ICE payloads - it is a dumb pipe for them by design.
  socket.on("signal", (payload) => {
    const { code, kind, data } = payload ?? {};
    if (kind !== "offer" && kind !== "answer" && kind !== "ice-candidate") return;
    if (!state.role || code !== state.code) return;

    store.touch(code);
    const peerSocketId = store.getPeerSocketId(code, state.role);
    if (peerSocketId) {
      io.to(peerSocketId).emit("signal", { type: "signal", kind, data });
    }
  });

  socket.on("leave", () => {
    if (!state.code || !state.role) return;
    const peerSocketId = store.getPeerSocketId(state.code, state.role);
    store.leave(state.code, state.role);
    if (peerSocketId) io.to(peerSocketId).emit("peer-left", { type: "peer-left" });
    socket.leave(state.code);
    state.code = null;
    state.role = null;
  });

  socket.on("ping-server", (_p, ack) => {
    if (typeof ack === "function") ack({ type: "pong" });
  });

  socket.on("disconnect", () => {
    if (!state.code || !state.role) return;
    const peerSocketId = store.getPeerSocketId(state.code, state.role);
    // Deliberately does NOT delete the room. The peer may be mid-transfer and
    // this side is expected to come back with `rejoin` on the same code; the
    // TTL sweep reclaims rooms that never return.
    if (peerSocketId) io.to(peerSocketId).emit("peer-left", { type: "peer-left" });
  });
});

httpServer.listen(PORT, () => {
  console.log(`signaling server listening on :${PORT}`);
});

export { app, io, httpServer, store };
