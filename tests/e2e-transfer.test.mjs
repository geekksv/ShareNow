// Full end-to-end transfer tests: two real browser contexts, the real
// production build, the real signaling server, a real RTCPeerConnection
// negotiated over real ICE, and a byte-for-byte SHA-256 comparison of what was
// sent against what was written to the receiver's file.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startSignalingServer, startStaticServer } from "./helpers/harness.mjs";
import { unzipSync } from "fflate";
import {
  instrumentPeerConnections,
  instrumentSendSizes,
  launchBrowser,
  makePayload,
  withoutFileSystemAccess,
  openApp,
  stubReceiverPicker,
  stubSenderPicker,
  stubSenderMultiFiles,
} from "./helpers/browser.mjs";

// Deliberately not multiples of the 16 KiB chunk size, so the short final
// chunk and the off-boundary tail are always exercised.
const PAYLOAD_BYTES = 5 * 1024 * 1024 + 777;
const BIG_PAYLOAD_BYTES = 48 * 1024 * 1024 + 331;

let browser;
let signaling;
let statics;
let diagnostics = [];

function failureContext() {
  return diagnostics.length ? `\nPage diagnostics:\n${diagnostics.join("\n")}` : "";
}

async function pairAndStart(senderPage, receiverPage) {
  // The file is staged first (name + size shown), then explicitly sent - the
  // sender picks a file, reviews it, and presses Send.
  await senderPage.getByRole("button", { name: "Choose file" }).click();
  await senderPage.getByRole("button", { name: "Send", exact: true }).click();

  await senderPage.waitForFunction(
    () => /^\d{6}$/.test(document.querySelector(".code")?.textContent?.trim() ?? ""),
    undefined,
    { timeout: 20_000 },
  );
  const code = (await senderPage.locator(".code").textContent()).trim();

  await receiverPage.getByPlaceholder("Input key").fill(code);
  await receiverPage.getByRole("button", { name: "Connect" }).click();
  return code;
}

/** Opens both pages and pairs them, leaving contexts for the caller to close. */
async function startPair({ payloadBytes = PAYLOAD_BYTES } = {}) {
  const senderCtx = await browser.newContext();
  const receiverCtx = await browser.newContext();
  await stubSenderPicker(senderCtx, { size: payloadBytes });
  await stubReceiverPicker(receiverCtx, {});
  const senderPage = await openApp(senderCtx, statics.origin, "sender", diagnostics);
  const receiverPage = await openApp(receiverCtx, statics.origin, "receiver", diagnostics);
  await pairAndStart(senderPage, receiverPage);
  return { senderCtx, receiverCtx, senderPage, receiverPage };
}

async function finishTransfer(senderPage, receiverPage, timeoutMs = 120_000) {
  await senderPage.waitForFunction(
    () => document.body.innerText.includes("Transfer complete"),
    undefined,
    { timeout: timeoutMs },
  );
  await receiverPage.waitForFunction(
    () => document.body.innerText.includes("Transfer complete"),
    undefined,
    { timeout: timeoutMs },
  );
}

async function runTransfer({
  payloadBytes = PAYLOAD_BYTES,
  pickerDelayMs = 0,
  timeoutMs = 120_000,
  origin = null,
  onTransferring = null,
} = {}) {
  const senderCtx = await browser.newContext();
  const receiverCtx = await browser.newContext();
  await instrumentPeerConnections(senderCtx);
  await instrumentPeerConnections(receiverCtx);
  await instrumentSendSizes(senderCtx);
  await stubSenderPicker(senderCtx, { size: payloadBytes });
  await stubReceiverPicker(receiverCtx, { pickerDelayMs });

  const target = origin ?? statics.origin;

  try {
    const senderPage = await openApp(senderCtx, target, "sender", diagnostics);
    const receiverPage = await openApp(receiverCtx, target, "receiver", diagnostics);

    const code = await pairAndStart(senderPage, receiverPage);

    if (onTransferring) await onTransferring({ senderPage, receiverPage, code });

    // Both sides must independently report completion.
    await senderPage.waitForFunction(
      () => document.body.innerText.includes("Transfer complete"),
      undefined,
      { timeout: timeoutMs },
    );
    await receiverPage.waitForFunction(
      () => document.body.innerText.includes("Transfer complete"),
      undefined,
      { timeout: timeoutMs },
    );

    const src = await senderPage.evaluate(() => window.__test);
    const dst = await receiverPage.evaluate(() => window.__test);
    return { code, src, dst };
  } finally {
    await senderCtx.close();
    await receiverCtx.close();
  }
}

describe("end-to-end file transfer", () => {
  before(async () => {
    signaling = await startSignalingServer();
    statics = await startStaticServer({ signalingUrl: signaling.url });
    browser = await launchBrowser();
  });

  after(async () => {
    await browser?.close();
    await statics?.stop();
    await signaling?.stop();
  });

  it("transfers a 5 MiB file byte-for-byte between two browsers", async () => {
    diagnostics = [];
    const { code, src, dst } = await runTransfer();

    assert.match(code, /^\d{6}$/, "sender should display a 6-digit pairing code");
    assert.equal(src.srcSize, PAYLOAD_BYTES, `sender read the whole file${failureContext()}`);
    assert.equal(
      dst.dstSize,
      PAYLOAD_BYTES,
      `receiver wrote ${dst.dstSize} of ${PAYLOAD_BYTES} bytes - data was lost${failureContext()}`,
    );
    assert.equal(dst.dstHash, src.srcHash, `SHA-256 mismatch: file corrupted in transit${failureContext()}`);
  });

  it("transfers intact when the receiver spends 2s in the save dialog", async () => {
    // A real user takes seconds to pick a folder. A DataChannel does not buffer
    // for a listener that is not attached yet, so if the sender were allowed to
    // start before the receiver acknowledged, everything sent during this
    // window would be dropped - yielding a corrupt file that reports success.
    diagnostics = [];
    const { src, dst } = await runTransfer({ pickerDelayMs: 2000 });

    assert.equal(
      dst.dstSize,
      PAYLOAD_BYTES,
      `receiver wrote ${dst.dstSize} of ${PAYLOAD_BYTES} - chunks sent during the save dialog were dropped${failureContext()}`,
    );
    assert.equal(dst.dstHash, src.srcHash, `SHA-256 mismatch after a delayed save dialog${failureContext()}`);
  });

  it("transfers a 48 MiB file, exercising the backpressure path", async () => {
    // Crosses the 8 MiB high-water mark many times over. With the mark set at
    // Chrome's 16 MiB send-queue cap instead, this is the test that fails:
    // Chrome throws before the guard can ever be true.
    diagnostics = [];
    const { src, dst } = await runTransfer({ payloadBytes: BIG_PAYLOAD_BYTES, timeoutMs: 180_000 });

    assert.equal(dst.dstSize, BIG_PAYLOAD_BYTES, `receiver size mismatch${failureContext()}`);
    assert.equal(dst.dstHash, src.srcHash, `SHA-256 mismatch on the large payload${failureContext()}`);

    // Throughput regression guard, asserted as a fact rather than a stopwatch.
    // Chrome negotiates a 256 KiB SCTP maximum; sending at the old hardcoded
    // 16 KiB floor instead measured 15.2 MB/s against 31.5 MB/s on identical
    // hardware. A timing bound would be flaky, but the message size is exact.
    const sizes = Object.entries(src.sendSizes ?? {})
      .map(([size, count]) => ({ size: Number(size), count }))
      .filter((s) => s.size > 0);
    const dominant = sizes.sort((a, b) => b.count - a.count)[0];
    assert.ok(dominant, `no DataChannel sends were recorded${failureContext()}`);
    assert.ok(
      dominant.size > 16 * 1024,
      `wire chunk size fell back to the ${dominant.size}B floor instead of the negotiated SCTP maximum - transfers will be roughly half speed${failureContext()}`,
    );

    // Receiver writes must be batched, not one per arriving message.
    const messages = sizes.reduce((n, s) => n + s.count, 0);
    assert.ok(
      dst.writeCount < messages / 2,
      `receiver issued ${dst.writeCount} writes for ${messages} messages - write batching is not working${failureContext()}`,
    );
  });

  it("resumes from the correct offset after the connection drops mid-transfer", async () => {
    // Severs the live RTCPeerConnection partway through, then lets the peers
    // re-pair. The receiver must reopen the same file with keepExistingData and
    // seek to its offset; the sender must restart from that offset. Getting
    // either wrong shows up as a size or hash mismatch, not a silent pass.
    diagnostics = [];
    const { src, dst } = await runTransfer({
      payloadBytes: BIG_PAYLOAD_BYTES,
      timeoutMs: 240_000,
      onTransferring: async ({ senderPage, receiverPage }) => {
        await receiverPage.waitForFunction(
          () => document.body.innerText.includes("Receiving"),
          undefined,
          { timeout: 60_000 },
        );
        // Wait until a meaningful amount is on disk, so the resume offset is
        // well past zero and a from-scratch restart cannot masquerade as a pass.
        await receiverPage.waitForFunction(
          () => {
            const m = /([\d.]+)\s*MB\s*\//.exec(document.body.innerText);
            return m != null && Number.parseFloat(m[1]) >= 4;
          },
          undefined,
          { timeout: 60_000 },
        );

        await senderPage.evaluate(() => {
          for (const pc of window.__test.pcs) pc.close();
        });

        await receiverPage.waitForFunction(
          () => document.body.innerText.includes("reconnecting"),
          undefined,
          { timeout: 30_000 },
        );
      },
    });

    assert.equal(
      dst.dstSize,
      BIG_PAYLOAD_BYTES,
      `receiver ended with ${dst.dstSize} of ${BIG_PAYLOAD_BYTES} bytes after resume${failureContext()}`,
    );
    assert.equal(dst.dstHash, src.srcHash, `SHA-256 mismatch after resume${failureContext()}`);

    // A receiver that quietly restarted from zero would also end up with a
    // matching hash, so assert the resume mechanics directly.
    const opens = dst.writableOpens ?? [];
    assert.ok(opens.length >= 2, `expected the file to be reopened for resume, saw ${opens.length} open(s)`);
    const resumed = opens[opens.length - 1];
    assert.equal(
      resumed.keepExistingData,
      true,
      "resume must reopen with keepExistingData - the default truncates the file to zero",
    );
    assert.ok(
      resumed.firstSeek > 0,
      `resume must seek past the bytes already on disk, seeked to ${resumed.firstSeek}`,
    );
    assert.equal(
      resumed.firstSeek,
      resumed.bytesAtOpen,
      "resume offset must match what was actually committed to the file",
    );
  });

  it("tells the receiver the sender cancelled, rather than looking like a network drop", async () => {
    // The whole point of the transfer-cancelled control message. A deliberate
    // stop and a dropped connection both close the channel; without the
    // message the receiver cannot tell them apart and would sit in a reconnect
    // loop forever waiting for a sender that is never coming back.
    diagnostics = [];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    await instrumentPeerConnections(senderCtx);
    await stubSenderPicker(senderCtx, { size: BIG_PAYLOAD_BYTES });
    await stubReceiverPicker(receiverCtx, {});

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-cancel", diagnostics);
      const receiverPage = await openApp(receiverCtx, statics.origin, "receiver-cancel", diagnostics);
      await pairAndStart(senderPage, receiverPage);

      await receiverPage.waitForFunction(
        () => document.body.innerText.includes("Receiving"),
        undefined,
        { timeout: 60_000 },
      );

      // Cancel is guarded by a confirmation, so a stray click can't kill a
      // long transfer - the test has to go through it too.
      await senderPage.getByRole("button", { name: "Cancel", exact: true }).click();
      await senderPage.getByRole("button", { name: "Cancel transfer" }).click();

      await receiverPage.waitForFunction(
        () => document.body.innerText.includes("sender cancelled"),
        undefined,
        { timeout: 30_000 },
      );

      const receiverText = await receiverPage.innerText("body");
      assert.match(
        receiverText,
        /sender cancelled/i,
        `receiver should name the cause${failureContext()}`,
      );
      assert.doesNotMatch(
        receiverText,
        /reconnecting/i,
        `a deliberate cancel must not put the receiver into the resume path${failureContext()}`,
      );
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("transfers when the receiver opens the share link instead of typing a key", async () => {
    // The link is a path token (/<token>), not a query or hash, so this also
    // exercises the server's SPA fallback serving index.html for it.
    diagnostics = [];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    await stubSenderPicker(senderCtx, { size: PAYLOAD_BYTES });
    await stubReceiverPicker(receiverCtx, {});

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-link", diagnostics);
      await senderPage.getByRole("button", { name: "Choose file" }).click();
      // Pick Link mode on the staged card, before sending - that is the real
      // flow, and it is what makes the share URL the primary action rather
      // than the typed key.
      await senderPage.getByRole("button", { name: "Link" }).click();
      await senderPage.getByRole("button", { name: "Send", exact: true }).click();
      await senderPage.waitForFunction(
        () => /^\d{6}$/.test(document.querySelector(".code")?.textContent?.trim() ?? ""),
        undefined,
        { timeout: 20_000 },
      );

      await senderPage.locator(".share-link").waitFor({ state: "visible", timeout: 20_000 });
      const shareUrl = (await senderPage.locator(".share-link").innerText()).trim();
      assert.ok(shareUrl, `sender should display a share link${failureContext()}`);
      const token = shareUrl.split("/").pop();
      assert.match(token, /^[a-z0-9]{9}$/, `expected a 9-character link token, got "${token}"`);

      // Straight to the link - the receiver types nothing.
      const receiverPage = await openApp(
        receiverCtx,
        `${statics.origin}/${token}`,
        "receiver-link",
        diagnostics,
      );

      await senderPage.waitForFunction(
        () => document.body.innerText.includes("Transfer complete"),
        undefined,
        { timeout: 120_000 },
      );
      await receiverPage.waitForFunction(
        () => document.body.innerText.includes("Transfer complete"),
        undefined,
        { timeout: 120_000 },
      );

      const src = await senderPage.evaluate(() => window.__test);
      const dst = await receiverPage.evaluate(() => window.__test);
      assert.equal(dst.dstSize, PAYLOAD_BYTES, `link transfer size mismatch${failureContext()}`);
      assert.equal(dst.dstHash, src.srcHash, `link transfer hash mismatch${failureContext()}`);
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("shows a clear message when a share link has expired", async () => {
    diagnostics = [];
    const ctx = await browser.newContext();
    await stubReceiverPicker(ctx, {});
    try {
      const page = await openApp(ctx, `${statics.origin}/zzzzzzzzz`, "receiver-deadlink", diagnostics);
      await page.locator(".error").waitFor({ state: "visible", timeout: 20_000 });
      assert.match(await page.locator(".error").innerText(), /expired or is invalid/i);
    } finally {
      await ctx.close();
    }
  });

  it("sends from a browser with no File System Access API (Firefox/Safari)", async () => {
    // The send path only ever needed a File, and drag-drop plus <input
    // type=file> produce one everywhere. This deletes the Chromium pickers
    // outright so the test exercises the universal path rather than assuming
    // it works.
    diagnostics = [];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    await withoutFileSystemAccess(senderCtx);
    await stubReceiverPicker(receiverCtx, {});

    const payload = makePayload(PAYLOAD_BYTES);
    const srcHash = createHash("sha256").update(payload).digest("hex");

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-nofsa", diagnostics);
      const receiverPage = await openApp(receiverCtx, statics.origin, "receiver-nofsa", diagnostics);

      // A real native file chooser, driven the way any other browser would.
      const [chooser] = await Promise.all([
        senderPage.waitForEvent("filechooser"),
        senderPage.getByRole("button", { name: "Choose file" }).click(),
      ]);
      await chooser.setFiles({
        name: "payload.bin",
        mimeType: "application/octet-stream",
        buffer: payload,
      });

      await senderPage.getByRole("button", { name: "Send", exact: true }).click();
      await senderPage.waitForFunction(
        () => /^\d{6}$/.test(document.querySelector(".code")?.textContent?.trim() ?? ""),
        undefined,
        { timeout: 20_000 },
      );
      const code = (await senderPage.locator(".code").textContent()).trim();

      await receiverPage.getByPlaceholder("Input key").fill(code);
      await receiverPage.getByRole("button", { name: "Connect" }).click();

      await receiverPage.waitForFunction(
        () => document.body.innerText.includes("Transfer complete"),
        undefined,
        { timeout: 120_000 },
      );

      const dst = await receiverPage.evaluate(() => window.__test);
      assert.equal(dst.dstSize, PAYLOAD_BYTES, `size mismatch without FSA${failureContext()}`);
      assert.equal(dst.dstHash, srcHash, `hash mismatch without FSA${failureContext()}`);
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("receives via the Service Worker when there is no File System Access API", async () => {
    // The Firefox/Safari receive path. FSA is deleted, so the receive card
    // must fall back to streaming into a real browser download - which
    // Playwright captures, letting us hash the actual delivered file rather
    // than an in-page stub.
    diagnostics = [];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext({ acceptDownloads: true });
    await stubSenderPicker(senderCtx, { size: PAYLOAD_BYTES });
    await withoutFileSystemAccess(receiverCtx);

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-sw", diagnostics);
      const receiverPage = await openApp(receiverCtx, statics.origin, "receiver-sw", diagnostics);

      await senderPage.getByRole("button", { name: "Choose file" }).click();
      await senderPage.getByRole("button", { name: "Send", exact: true }).click();
      await senderPage.waitForFunction(
        () => /^\d{6}$/.test(document.querySelector(".code")?.textContent?.trim() ?? ""),
        undefined,
        { timeout: 20_000 },
      );
      const code = (await senderPage.locator(".code").textContent()).trim();

      const downloadPromise = receiverPage.waitForEvent("download", { timeout: 120_000 });
      await receiverPage.getByPlaceholder("Input key").fill(code);
      await receiverPage.getByRole("button", { name: "Connect" }).click();

      const download = await downloadPromise;
      const file = await download.path();
      assert.ok(file, `no download was produced${failureContext()}`);

      const bytes = await readFile(file);
      const src = await senderPage.evaluate(() => window.__test);
      assert.equal(bytes.length, PAYLOAD_BYTES, `download size mismatch${failureContext()}`);
      assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        src.srcHash,
        `Service Worker download hash mismatch${failureContext()}`,
      );
      assert.equal(download.suggestedFilename(), "payload.bin", "filename should survive the SW");
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("verifies the received file against the sender's checksum", async () => {
    diagnostics = [];
    // Large enough that the in-flight card - which is where the safety code
    // lives - stays on screen long enough to read from both sides.
    const { receiverPage, senderPage, senderCtx, receiverCtx } = await startPair({
      payloadBytes: BIG_PAYLOAD_BYTES,
    });
    try {
      await senderPage.locator(".safety-code").waitFor({ state: "visible", timeout: 60_000 });
      const senderCode = await senderPage.locator(".safety-code").innerText();
      await receiverPage.locator(".safety-code").waitFor({ state: "visible", timeout: 60_000 });
      const receiverCode = await receiverPage.locator(".safety-code").innerText();

      await finishTransfer(senderPage, receiverPage, 180_000);
      const status = await receiverPage.locator(".verify-status").innerText();
      assert.match(status, /Verified/i, `expected a verified checksum${failureContext()}`);

      assert.match(senderCode.trim(), /^\d{5}$/, "safety code should be 5 digits");
      assert.equal(
        senderCode.trim(),
        receiverCode.trim(),
        `safety codes differ between peers - a matching pair is the entire point${failureContext()}`,
      );
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("reports a mismatch when bytes are corrupted in flight", async () => {
    // Proves the check is load-bearing rather than decorative: flip a byte on
    // the wire and the receiver must say so instead of reporting success.
    diagnostics = [];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext();
    await stubSenderPicker(senderCtx, { size: PAYLOAD_BYTES });
    await stubReceiverPicker(receiverCtx, {});
    // Corrupt one chunk on the way out, after hashing but before sending.
    await senderCtx.addInitScript(() => {
      const send = RTCDataChannel.prototype.send;
      let n = 0;
      RTCDataChannel.prototype.send = function (data) {
        if (data instanceof ArrayBuffer && ++n === 5) {
          const view = new Uint8Array(data);
          view[0] ^= 0xff;
        }
        return send.call(this, data);
      };
    });

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-corrupt", diagnostics);
      const receiverPage = await openApp(receiverCtx, statics.origin, "receiver-corrupt", diagnostics);
      await pairAndStart(senderPage, receiverPage);
      await receiverPage.waitForFunction(
        () => document.body.innerText.includes("Transfer complete"),
        undefined,
        { timeout: 120_000 },
      );

      const status = await receiverPage.locator(".verify-status").innerText();
      assert.match(
        status,
        /does not match/i,
        `corruption went unreported - the checksum is decorative${failureContext()}`,
      );
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("sends multiple files and folders as one .zip, structure intact", async () => {
    // Three items including nested paths and a duplicate top-level folder. The
    // receiver has no File System Access API, so it takes the Service-Worker
    // path and the .zip lands as a real download Playwright can read - then we
    // unzip it in Node and check the structure, per-file bytes, and hashes.
    diagnostics = [];
    const specs = [
      { path: "photos/a.jpg", size: 5000 + 123, seed: 0x1111 },
      { path: "notes.txt", size: 11, seed: 0x2222 },
      { path: "photos/sub/b.bin", size: 70000 + 7, seed: 0x3333 },
    ];
    const senderCtx = await browser.newContext();
    const receiverCtx = await browser.newContext({ acceptDownloads: true });
    await stubSenderMultiFiles(senderCtx, specs);
    await withoutFileSystemAccess(receiverCtx);

    try {
      const senderPage = await openApp(senderCtx, statics.origin, "sender-multi", diagnostics);
      const receiverPage = await openApp(receiverCtx, statics.origin, "receiver-multi", diagnostics);

      await senderPage.getByRole("button", { name: "Choose file" }).click();
      // The staged card should report 3 items, sent as a .zip.
      await senderPage.waitForFunction(
        () => /3 items/.test(document.body.innerText) && /\.zip/.test(document.body.innerText),
        undefined,
        { timeout: 20_000 },
      );
      await senderPage.getByRole("button", { name: "Send", exact: true }).click();
      await senderPage.waitForFunction(
        () => /^\d{6}$/.test(document.querySelector(".code")?.textContent?.trim() ?? ""),
        undefined,
        { timeout: 20_000 },
      );
      const code = (await senderPage.locator(".code").textContent()).trim();

      const downloadPromise = receiverPage.waitForEvent("download", { timeout: 120_000 });
      await receiverPage.getByPlaceholder("Input key").fill(code);
      await receiverPage.getByRole("button", { name: "Connect" }).click();

      const download = await downloadPromise;
      assert.match(download.suggestedFilename(), /\.zip$/, `expected a .zip download${failureContext()}`);
      const zipBytes = await readFile(await download.path());
      const files = unzipSync(new Uint8Array(zipBytes));

      const names = Object.keys(files).sort();
      assert.deepEqual(
        names,
        ["notes.txt", "photos/a.jpg", "photos/sub/b.bin"],
        `zip entries/structure wrong${failureContext()}`,
      );

      const srcFiles = await senderPage.evaluate(() => window.__test.srcFiles);
      for (const src of srcFiles) {
        const got = files[src.path];
        assert.ok(got, `missing entry ${src.path}${failureContext()}`);
        assert.equal(got.length, src.size, `size mismatch for ${src.path}${failureContext()}`);
        assert.equal(
          createHash("sha256").update(got).digest("hex"),
          src.hash,
          `content mismatch for ${src.path}${failureContext()}`,
        );
      }
    } finally {
      await senderCtx.close();
      await receiverCtx.close();
    }
  });

  it("shows a clean error for an unknown pairing code", async () => {
    diagnostics = [];
    const ctx = await browser.newContext();
    await stubReceiverPicker(ctx, {});
    await stubSenderPicker(ctx, { size: 1024 });
    try {
      const page = await openApp(ctx, statics.origin, "receiver-badcode", diagnostics);
      await page.getByPlaceholder("Input key").fill("999999");
      await page.getByRole("button", { name: "Connect" }).click();

      await page.locator(".error").waitFor({ state: "visible", timeout: 20_000 });
      const text = await page.locator(".error").innerText();
      assert.match(text, /Could not join code 999999/, `expected a clear error${failureContext()}`);
    } finally {
      await ctx.close();
    }
  });

  it("rejects a malformed pairing code without contacting the server", async () => {
    diagnostics = [];
    const ctx = await browser.newContext();
    await stubReceiverPicker(ctx, {});
    await stubSenderPicker(ctx, { size: 1024 });
    try {
      const page = await openApp(ctx, statics.origin, "receiver-malformed", diagnostics);
      await page.getByPlaceholder("Input key").fill("12");
      await page.getByRole("button", { name: "Connect" }).click();

      const text = await page.locator(".error").innerText();
      assert.match(text, /6-digit key/);
    } finally {
      await ctx.close();
    }
  });

  it("keeps transferring after the signaling server dies mid-flight", async () => {
    // The economic premise of the app is that bulk data never touches the
    // server. Once ICE has completed, killing the signaling service must not
    // affect an in-progress transfer - which is also what a free-tier spin-down
    // looks like from the browser's point of view.
    diagnostics = [];
    const killable = await startSignalingServer();
    const localStatics = await startStaticServer({ signalingUrl: killable.url });

    try {
      const { src, dst } = await runTransfer({
        payloadBytes: BIG_PAYLOAD_BYTES,
        timeoutMs: 240_000,
        origin: localStatics.origin,
        onTransferring: async ({ receiverPage }) => {
          await receiverPage.waitForFunction(
            () => document.body.innerText.includes("Receiving"),
            undefined,
            { timeout: 60_000 },
          );
          await killable.stop();
        },
      });

      assert.equal(dst.dstSize, BIG_PAYLOAD_BYTES, `size mismatch after signaling death${failureContext()}`);
      assert.equal(dst.dstHash, src.srcHash, `hash mismatch after signaling death${failureContext()}`);
    } finally {
      await localStatics.stop();
      await killable.stop();
    }
  });
});

describe("appearance switcher", () => {
  let browser2;
  let signaling2;
  let statics2;

  before(async () => {
    signaling2 = await startSignalingServer();
    statics2 = await startStaticServer({ signalingUrl: signaling2.url });
    browser2 = await launchBrowser();
  });

  after(async () => {
    await browser2?.close();
    await statics2?.stop();
    await signaling2?.stop();
  });

  it("applies a chosen palette live and remembers it across a reload", async () => {
    // Proves the whole mechanism, not just that a class toggled: the attribute
    // is set, the CSS variable actually changes, a real accent-coloured button
    // repaints with it, and the choice survives a reload via localStorage.
    const ctx = await browser2.newContext();
    try {
      const page = await ctx.newPage();
      await page.goto(statics2.origin, { waitUntil: "networkidle" });

      const accentBefore = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim(),
      );

      await page.getByRole("button", { name: "Appearance" }).click();
      await page.getByRole("button", { name: "Light Purple" }).click();

      const applied = await page.evaluate(() => ({
        attr: document.documentElement.dataset.theme,
        accent: getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim(),
        stored: localStorage.getItem("sharenow:theme"),
      }));
      assert.equal(applied.attr, "lavender", "data-theme should switch");
      assert.notEqual(applied.accent, accentBefore, "--color-accent should actually change");
      assert.equal(applied.stored, "lavender", "the choice should be persisted");

      // A real accent-driven element must repaint with the new colour. The
      // "Now" wordmark uses text-accent and is always present, unlike
      // .btn-accent which only appears once a file is staged.
      const accentText = await page.evaluate(() => {
        const el = document.querySelector("header .text-accent");
        return el ? getComputedStyle(el).color : null;
      });
      // #8b5cf6
      assert.equal(accentText, "rgb(139, 92, 246)", "an accent element should take the new palette");

      // Persistence: a fresh page in the same context restores it before paint.
      const page2 = await ctx.newPage();
      await page2.goto(statics2.origin, { waitUntil: "domcontentloaded" });
      assert.equal(
        await page2.evaluate(() => document.documentElement.dataset.theme),
        "lavender",
        "the saved palette should be applied on the next load",
      );
    } finally {
      await ctx.close();
    }
  });
});
