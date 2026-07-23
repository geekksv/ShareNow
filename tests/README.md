# ShareNow test suite

```bash
npm test                # builds the frontend, then runs everything
npm run test:signaling  # protocol tests only, no browser
npm run test:e2e        # browser-to-browser transfer tests
```

## What is real and what is stubbed

These are genuine end-to-end tests, not mocks of the transfer engine:

| Component | In the test |
|---|---|
| Signaling server | Real `backend/server.js` child process, started the way `npm start` does |
| Frontend | Real `frontend/dist` production build, served over HTTP with a synthesised `/config.json` |
| Pairing | Real 6-digit code read off the sender's screen and typed into the receiver's input |
| WebRTC | Real `RTCPeerConnection`, real ICE negotiation, real `RTCDataChannel`s |
| Chunking / backpressure / write queue | Real `send-pipeline.ts` / `receive-pipeline.ts` |
| Integrity | SHA-256 of the source bytes vs SHA-256 of everything written to the destination |
| **File pickers** | **Stubbed** — `showOpenFilePicker` / `showSaveFilePicker` open native OS dialogs no automation tool can drive |

The pickers are the only fakes. The sender's stub produces a deterministic xorshift32 payload —
real entropy, because an all-zero file would hide chunk-boundary and offset bugs behind
coincidentally-equal bytes — and the receiver's stub is an in-memory file.

That receiver stub deliberately models two real `FileSystemWritableFileStream` behaviours:
`createWritable()` **truncates unless `keepExistingData: true`**, and writes land at the cursor
set by `seek()`. A naive append-only sink would let a missing `keepExistingData` or a missing
`seek()` pass silently, which is the exact bug class the resume test exists to catch. It also
records every `createWritable()` call so the resume test can assert the file was genuinely
reopened and skipped ahead, rather than quietly restarted from zero (which would also produce a
matching hash).

Payload sizes are deliberately **not** multiples of the 16 KiB chunk size, so the short final
chunk is always exercised.

## Coverage

`signaling.test.mjs` — health check, code issuance, pairing, bidirectional signal relay,
`CODE_NOT_FOUND`, an intruder being refused an occupied role, `peer-left`, rejoin-after-drop,
per-IP rate limiting, and malformed-frame resilience.

`e2e-transfer.test.mjs`
- 5 MiB transfer, byte-for-byte hash verification
- transfer where the receiver spends 2s in the save dialog — a human-speed delay during which
  the sender must not yet be transmitting
- 48 MiB transfer, crossing the 8 MiB high-water mark and exercising `bufferedamountlow`
- **connection severed mid-transfer** → peers re-pair and resume from the receiver's offset,
  asserting `keepExistingData`, a non-zero seek, and a final matching hash
- unknown pairing code → clean error
- malformed pairing code → rejected client-side without contacting the server
- **signaling server killed mid-transfer** → transfer still completes intact, proving bulk data
  never touches the server (the premise of the zero-cost hosting model, and what a free-tier
  spin-down looks like to the browser)

## Environment notes

Chromium is launched with `--disable-features=WebRtcHideLocalIpsWithMdns`. Without it Chrome
replaces local ICE candidates with `.local` mDNS names, which do not resolve inside a container,
and the two contexts can never form a candidate pair. `tests/helpers/browser.mjs` resolves the
Chromium binary from the local Playwright cache.

The shared test server runs with the per-IP rate limit raised, since every test client comes from
127.0.0.1 and the production burst of 5 would starve later tests of pairing codes. The rate-limit
test starts its own server with the real defaults.
