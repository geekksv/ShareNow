<div align="center">

<img src="frontend/public/favicon.svg" width="72" height="72" alt="ShareNow">

# ShareNow

**Peer-to-peer file transfer in the browser. No uploads, no size limit, nothing stored.**

[![Node](https://img.shields.io/badge/node-%E2%89%A520-3c873a)](https://nodejs.org)
[![React](https://img.shields.io/badge/react-19-149eca)](https://react.dev)
[![WebRTC](https://img.shields.io/badge/transport-WebRTC%20DataChannel-ff2d55)](https://developer.mozilla.org/docs/Web/API/RTCDataChannel)
[![Tests](https://img.shields.io/badge/tests-27%20passing-2ea043)](#testing)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

---

## What is ShareNow?

Two people pair with a 6-digit key or a share link, and the file streams **directly from one
browser to the other** over a WebRTC DataChannel. The server exchanges pairing codes and WebRTC
negotiation messages and nothing else — it never receives, buffers, or forwards a single byte of
file data.

That one property is what the whole project is built around:

```
                             ┌──────────────────────┐
                             │     Third party      │
                             │  Size caps, quotas   │
                             │ Your file on their   │
                             │        disks         │
                             └──────────────────────┘
                               ▲                 │
              upload to server │                 │ download from server
        (limited to their speed)                 ▼ (limited to their speed)
        ┌──────────┐                                       ┌──────────┐
        │    You   │ ────────────────────────────────────▶ │   Them   │
        └──────────┘         ShareNow — direct             └──────────┘
                       ∞ no size or speed cap
                       ⇄ direct, private connection
```

| | Conventional services | ShareNow |
|---|---|---|
| **Route** | Your device → their server → recipient | Your device → recipient |
| **Size limit** | Whatever their plan allows | None — bounded by disk, not by us |
| **Speed** | Their servers' spare capacity | Your connection to the other peer |
| **Storage** | A copy sits on their disks | Nothing is stored, anywhere |
| **Account** | Usually required | None |

Close the tab and the transfer is gone. There is nothing to delete afterwards, because nothing
was ever kept.

---

## Features

- **Unlimited file size.** Both sides stream to and from disk; neither ever holds more than a few
  MB in memory, so a 100 GB transfer uses about as much RAM as a 100 MB one.
- **Multiple files & folders.** Send a batch of files or a whole folder in one go; the receiver gets a single `.zip` with the folder structure intact, streamed in store mode so it works in every browser and stays flat in memory even for huge sets.
- **Two ways to pair.** *Direct* leads with a 6-digit key to read aloud; *Link* leads with a
  9-character share URL that connects the recipient with nothing to type. Both are peer-to-peer —
  they differ only in which door you hand over.
- **Native share sheet** on devices that support it, so sending the link is one tap rather than
  copy-then-go-find-an-app.
- **QR code** for phone-to-desktop pairing.
- **Automatic resume.** A dropped connection reconnects and continues from the exact byte it
  stopped at, rather than starting over.
- **Honest connection reporting.** The UI tells you whether the path is direct or relayed, because
  a relayed path is slow and you deserve to know which one you got.
- **Integrity verification.** Both sides hash the stream with SHA-256 in a worker and the receiver
  reports **Verified** — or a loud mismatch if a byte changed in flight.
- **Safety code.** Five digits derived from both DTLS fingerprints, shown on both devices. Matching
  codes prove the browsers negotiated with each other and not through something in the middle.
- **Survives a reload.** An interrupted transfer can be resumed after closing the tab, not just
  after a dropped connection.
- **Real cancellation semantics.** "The sender cancelled" and "the connection dropped" are
  distinguished and reported differently.
- **Accidental-loss guards.** Refresh and tab-close prompt while a transfer is live; Cancel is
  behind a confirmation.
- **Personalisation.** Six accent palettes (Rose, Light Purple, Ocean, Mint, Sunset, Graphite),
  chosen from the header, applied live and remembered across visits.

---

## Quick start

```bash
# signaling server → http://localhost:8080
npm --prefix backend install
npm --prefix backend start

# web app → http://localhost:5173
npm --prefix frontend install
npm --prefix frontend run dev
```

Open the app in two browser profiles (or two devices on the same network), drop a file on one
side, and enter the key on the other.

`frontend/public/config.json` holds the signaling URL, fetched at runtime rather than baked in at
build time. It ships **empty**, which means "the host that served this page" — so the
single-service deployment needs no post-deploy edit. Vite proxies `/socket.io` to :8080 in
development, so the same empty value works there too.

### Single-origin deployment

If `frontend/dist` exists, the backend serves it alongside socket.io — `express.static` is
registered before the SPA fallback, so real files win and only unknown paths resolve to
`index.html`, which is what makes share links work:

```bash
npm --prefix frontend run build
npm --prefix backend start        # serves the API *and* the built site on :8080
```

`ALLOWED_ORIGINS` is enforced on the WebSocket handshake via socket.io's `allowRequest`, not
through CORS headers alone — CORS does not apply to WebSocket connections, so a CORS-only
allowlist enforces nothing. There is a test for exactly that.

---

## Project structure

```
backend/          Express + socket.io signaling relay
  server.js       HTTP, socket handlers, static hosting, rate limiting
  lib/
    rendezvous.js in-memory rooms, pairing codes, share-link tokens, TTL sweep
    rate-limit.js per-IP token bucket

frontend/         React 19 + Vite + Tailwind v4
  src/lib/
    protocol.ts          wire types, chunk/backpressure constants, sentinels
    signaling-client.ts  socket.io wrapper with reconnect + rejoin
    webrtc-transport.ts  RTCPeerConnection, ICE, connection-type reporting
    buffered-channel.ts  control channel that can't drop early messages
    send-pipeline.ts     block reader, backpressure loop, chunking
    receive-pipeline.ts  write batching, resume, cancel handling
    file-sink.ts         destination interface (resumable vs not)
    fsa-sink.ts          File System Access writer - Chromium, resumable
    sw-sink.ts           Service Worker download - Firefox/Safari
    hasher.ts            streaming SHA-256 + DTLS safety code
    pending-transfer.ts  IndexedDB checkpoint for resume across a reload
  src/workers/           hash worker
  public/sw.js           download Service Worker
  src/components/        UI cards, progress, explainer, dialogs

tests/            signaling protocol tests + browser-to-browser E2E transfers
```

---

## How it works

### Pairing

The client asks the server for a room. It gets back a **6-digit key** and a **9-character share
link token**, which are deliberately different sizes:

- The **key** is read aloud or hand-typed, so it stays short. It survives being short because
  `create` is rate-limited per IP and rooms expire after 5 minutes unclaimed.
- The **link** gets pasted into chat apps, where it can leak and be retried at leisure.
  31⁹ ≈ 2.6 × 10¹³ makes guessing hopeless — but only because tokens come from
  `crypto.randomInt`, not `Math.random`, which would let anyone who has seen a few tokens predict
  others. The alphabet omits `0/o/1/l/i`.

`resolve` has its own rate-limit bucket, since it — not `create` — is the endpoint an attacker
would hammer to enumerate live transfers.

### Transfer

The sender reads the file in **4 MiB blocks**, slices each block in memory into
connection-sized messages, and prefetches the next block while sending the current one. The
receiver coalesces arriving chunks and writes ~1 MiB at a time through a
`FileSystemWritableFileStream`.

**Read size and wire size are deliberately independent**, because conflating them is expensive.
Measured in Chromium against an in-memory blob — zero disk I/O, so these are pure API-overhead
ceilings:

| Read granularity | Throughput |
|---|---|
| 16 KiB per `arrayBuffer()` | 30 MB/s |
| 64 KiB | 111 MB/s |
| 256 KiB | 277 MB/s |
| **4 MiB** | **481 MB/s** |

The wire chunk size is read from `RTCSctpTransport.maxMessageSize` rather than hardcoded. Chrome
negotiates 256 KiB; a fixed 16 KiB meant paying 16× the per-message overhead for cross-browser
headroom that only matters for browsers which cannot receive this way anyway.

End to end, those two changes measured **15.2 MB/s → 31.5 MB/s** on identical hardware.

### Three load-bearing details

Each is documented at its call site and covered by a test, because each one produced a bug that
*reported success* while corrupting data:

1. **The completion sentinel travels on the data channel, not the control channel.** SCTP
   guarantees ordering *within* a channel, never across two, so a completion signal sent on
   `control` can overtake the last chunks still in flight on `data` and truncate the file.
2. **The backpressure high-water mark sits at 8 MiB, well under Chrome's 16 MiB cap.** Chrome
   throws `OperationError` the instant a send would exceed that cap rather than blocking, so a
   mark set *at* the cap makes the `bufferedAmount` guard unreachable and every transfer above
   ~16 MiB dies with backpressure never engaging.
3. **The sender waits for an explicit `receiver-ready` ack.** A DataChannel does not buffer for a
   listener that has not attached yet, and the receiver sits in a native save dialog for however
   long a human takes. Sending before that ack silently discards those chunks.

### Resume

If the connection drops mid-transfer while both tabs stay open, the receiver commits what it has,
the peers re-pair on the same key, and the sender continues from the receiver's byte offset. The
receiver reopens the file with `keepExistingData: true` and seeks — the default **truncates to
zero**, which would destroy exactly the data being resumed onto.

The byte counter only advances once a write *resolves*, so a resume offset always describes bytes
genuinely on disk. Re-sending a little is harmless; claiming to have written something we didn't
is not.

Resuming after a **page reload** is not supported — that needs file handles persisted in
IndexedDB.

### Cancel vs. connection loss

A deliberate cancel and a network fault both close the DataChannel, so on their own they are
indistinguishable — and guessing wrong means telling someone "reconnecting…" forever about a peer
who deliberately left.

A cancel is therefore announced explicitly before teardown, as a sentinel **on the data channel**,
for the same ordering reason as above. Two consequences that are easy to get wrong:

- The cancel must **drain before the transport closes**, since closing a peer connection discards
  anything still queued.
- The cancelling side must **not** close the transport in its own `AbortError` handler, or it
  destroys the connection out from under the message it is sending.

Sentinel received ⇒ deliberate stop; report it, don't resume. Channel closed *without* it ⇒
network fault; commit the bytes and reconnect.

### NAT traversal

STUN first, which is what makes direct peer-to-peer work on most home and mobile networks and is
why no server sees file bytes. TURN falls back to the Open Relay Project — free and signup-free,
but a shared community pool of roughly 20 GB/month across all of its users worldwide.

It exists to unstick connections that would otherwise never form, **not** as bandwidth for
relaying 100 GB. On a network where STUN fails, expect a large transfer to be slow or to fail
rather than to quietly crawl. The UI reports when a connection is relayed for exactly this reason.

---

## Testing

```bash
npm test              # builds the frontend, then runs everything
npm run test:signaling # protocol only, no browser
npm run test:e2e       # browser-to-browser transfers
```

These are genuine end-to-end tests: a real signaling server child process, the real production
build, two real Chromium contexts, real ICE negotiation, real DataChannels, and byte-for-byte
SHA-256 verification. The **only** stubs are the two native file pickers, which no automation tool
can drive.

Coverage includes a 48 MiB transfer crossing the backpressure threshold, a save dialog held open
mid-transfer, a severed connection that resumes from the correct offset, a sender-initiated cancel
that must *not* look like a network drop, and **the signaling server killed mid-transfer** —
which still completes, proving bulk data never touches it.

See [`tests/README.md`](tests/README.md) for what is real and what is stubbed.

---

## Browser support

**Sending works in every modern browser. Receiving works in Chrome, Edge, Firefox and Safari** —
with one difference that is worth understanding.

| | Chrome / Edge | Firefox / Safari |
|---|---|---|
| Send | ✅ | ✅ |
| Receive | ✅ | ✅ |
| Choose where the file is saved | ✅ | ❌ goes to Downloads |
| Resume an interrupted transfer | ✅ | ❌ |

The difference is the **File System Access API**, which is Chromium-only. It is the only way for a
page to write into a real file at a byte offset, and `seek()` is what makes resume possible at
all — a partial file has to be reopened and continued.

Without it, the receive path streams into an ordinary browser download through a Service Worker
this repo ships (`frontend/public/sw.js`). That handles any file size without buffering in memory,
but a download cannot be reopened once it ends, so there is nothing to resume into. The receive
card says so rather than letting anyone discover it an hour in.

`streamsaver` does the same thing but loads its worker from a third-party origin, which would put
someone else's domain in the control plane of every download — untenable for an app whose premise
is that no third party touches your file. Hence the in-repo worker.

---

## Limitations

Stated plainly, because each is a deliberate trade-off rather than an oversight:

- **Both devices must be online simultaneously.** There is no server-side staging, by design.
- **Chromium only** (see above).
- **The save dialog cannot be skipped.** `startIn: "downloads"` opens it at the Downloads folder
  so saving is one click, but the File System Access API has no unprompted write to Downloads —
  that is a browser security boundary.
- **Resume is Chromium-only** (see Browser support). On Firefox and Safari an interrupted transfer
  has to start over.
- **Throughput is bounded by the slower peer's upload speed.** Roughly 48 Mbps up is needed to
  sustain 5–6 MB/s; the application-side ceilings have been removed, but no code can raise a
  network's.
- **One file per transfer.** Multi-file and folder support is not implemented yet.

---

## Deploying

See [`DEPLOY.md`](DEPLOY.md) for step-by-step free hosting — Cloudflare Pages for the frontend,
Render's free tier for the signaling server, no credit card required. The repo includes a
`render.yaml` blueprint.

## License

MIT
