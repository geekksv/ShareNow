import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { loadConfig } from "../lib/config";
import { SignalingClient } from "../lib/signaling-client";
import { WebRtcTransport, type ConnectionKind } from "../lib/webrtc-transport";
import { receiveFile, TransferInterrupted, type TransferMeta } from "../lib/receive-pipeline";
import type { FileSink, SinkRequest } from "../lib/file-sink";
import { FsaSink } from "../lib/fsa-sink";
import { ServiceWorkerSink } from "../lib/sw-sink";
import { canReceiveToDisk, canReceiveViaServiceWorker } from "../lib/env-support";
import { TransferCancelled } from "../lib/send-pipeline";
import { StreamingHasher } from "../lib/hasher";
import {
  clearPending,
  ensureWritable,
  loadPending,
  savePending,
  type PendingTransfer,
} from "../lib/pending-transfer";
import { useTransferProgress, formatBytes } from "../lib/use-transfer-progress";
import { useUnloadGuard } from "../lib/use-unload-guard";
import { TransferProgress } from "./TransferProgress";
import { ConnectionBadge } from "./ConnectionBadge";
import { ConfirmDialog } from "./ConfirmDialog";
import { DownloadIcon } from "./icons";

type Phase =
  | "idle"
  | "connecting"
  | "needs-destination"
  | "transferring"
  | "reconnecting"
  | "done"
  | "error";

const RECONNECT_DELAY_MS = 600;

/**
 * `startIn: "downloads"` opens the save dialog already pointing at the
 * Downloads folder, so saving there is a single click.
 *
 * The dialog itself cannot be removed. The File System Access API has no way
 * to write to Downloads unprompted - that is a browser security boundary, not
 * an oversight. The only no-dialog route is a Service Worker stream download,
 * which was rejected here because it makes resuming an interrupted transfer
 * impossible.
 */
function savePickerOptions(fileName: string): SaveFilePickerOptions {
  return { suggestedName: fileName, startIn: "downloads" };
}

const fade = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.18 },
};

export function ReceiveCard() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [codeInput, setCodeInput] = useState("");
  const [meta, setMeta] = useState<TransferMeta | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [connectionKind, setConnectionKind] = useState<ConnectionKind>("unknown");
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [safety, setSafety] = useState<string | null>(null);
  const [verified, setVerified] = useState<"ok" | "mismatch" | "unverified" | null>(null);
  const [pending, setPending] = useState<PendingTransfer | null>(null);

  const { snapshot, report, reset, start, stop } = useTransferProgress();

  const signalingRef = useRef<SignalingClient | null>(null);
  const transportRef = useRef<WebRtcTransport | null>(null);
  const codeRef = useRef<string>("");
  const attemptRef = useRef(false);
  const pendingRef = useRef(false);
  // Survives across reconnects: the handle is what makes it possible to reopen
  // the same file and append, instead of starting a second download.
  const resumeRef = useRef<{ fromOffset: number; sink: FileSink } | null>(null);
  const hasherRef = useRef<StreamingHasher | null>(null);
  // A resumed transfer only re-receives the tail, so a running hash would
  // describe part of the file. Verification is skipped rather than reported
  // wrongly.
  const resumedRef = useRef(false);
  // Checkpoint state for surviving a reload. Throttled to a couple of seconds
  // - persisting per batch would mean an IndexedDB write every few MB for no
  // extra safety.
  const checkpointRef = useRef<{
    sink: FileSink | null;
    handle: FileSystemFileHandle;
    meta: TransferMeta;
    at: number;
  } | null>(null);
  // Set only by the reload-resume flow, which carries a handle rather than a
  // live sink.
  const reloadResumeRef = useRef<{ fromOffset: number; handle: FileSystemFileHandle } | null>(null);
  // Parked resolver for the manual save-location prompt (see requestDestination).
  const destinationRef = useRef<{
    resolve: (sink: FileSink) => void;
    reject: (reason: unknown) => void;
  } | null>(null);

  // Arriving via a share link or QR scan: the URL is /<token>, so trade the
  // token for its pairing code and connect without making the user type
  // anything. Legacy /#code=123456 links still work.
  useEffect(() => {
    const hash = /#code=(\d{6})/.exec(window.location.hash);
    if (hash) {
      setCodeInput(hash[1]);
      return;
    }

    const path = /^\/([a-z0-9]{6,16})\/?$/.exec(window.location.pathname);
    if (!path) return;

    let cancelled = false;
    setPhase("connecting");

    void (async () => {
      try {
        const config = await loadConfig();
        const probe = new SignalingClient(config.signalingUrl);
        await probe.connect();
        const resolved = await probe.resolveToken(path[1]);
        probe.close();
        if (cancelled) return;

        if (!resolved) {
          setPhase("idle");
          setErrorMessage("This link has expired or is invalid. Ask for a new one.");
          return;
        }
        setCodeInput(resolved);
        // Straight into the transfer - the point of a link is that the
        // recipient doesn't have to type anything.
        void connectRef.current?.(resolved);
      } catch {
        if (!cancelled) {
          setPhase("idle");
          setErrorMessage("Couldn't reach the server to open that link.");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void loadPending().then(setPending);
  }, []);

  const fail = useCallback((message: string) => {
    setPhase("error");
    setErrorMessage(message);
  }, []);

  /**
   * Records how far the file has genuinely been written, so a reload can pick
   * it back up.
   *
   * Only for resumable sinks - persisting a Service Worker download would
   * offer a resume that cannot exist. Throttled to two seconds: the value it
   * stores is already conservative (committed bytes, not received), so writing
   * it more often buys nothing.
   */
  const checkpoint = useCallback((bytesWritten: number) => {
    const state = checkpointRef.current;
    if (!state || (state.sink && !state.sink.resumable)) return;
    const now = Date.now();
    if (now - state.at < 2_000) return;
    state.at = now;

    void savePending({
      transferId: state.meta.transferId,
      code: codeRef.current,
      fileName: state.meta.fileName,
      fileSize: state.meta.fileSize,
      bytesWritten,
      handle: state.handle,
    });
  }, []);

  /**
   * Continue a transfer that a reload interrupted.
   *
   * The click is load-bearing: Chrome drops write permission for a stored
   * handle when the page unloads and will only re-prompt during user
   * activation, so this cannot happen automatically on load.
   */
  const resumePending = useCallback(async () => {
    if (!pending) return;
    if (!(await ensureWritable(pending.handle))) {
      setErrorMessage("Permission to write that file was declined.");
      return;
    }

    // Deliberately not opened here. runAttempt opens exactly one writable for
    // the attempt; opening a second on the same file makes Chrome refuse the
    // write outright.
    reloadResumeRef.current = { fromOffset: pending.bytesWritten, handle: pending.handle };
    resumedRef.current = true;
    checkpointRef.current = {
      sink: null,
      handle: pending.handle,
      meta: {
        transferId: pending.transferId,
        fileName: pending.fileName,
        fileSize: pending.fileSize,
      },
      at: Date.now(),
    };
    setMeta({
      transferId: pending.transferId,
      fileName: pending.fileName,
      fileSize: pending.fileSize,
    });
    reset(pending.fileSize);
    report(pending.bytesWritten, pending.fileSize);
    setPending(null);
    setCodeInput(pending.code);
    await connectRef.current?.(pending.code);
  }, [pending, report, reset]);

  /**
   * Opens the save dialog, falling back to an explicit button when the browser
   * refuses.
   *
   * showSaveFilePicker requires *transient* user activation, which expires a
   * few seconds after a click. The user's activation came from pressing
   * Connect, but ICE negotiation and the sender's metadata can easily take
   * longer than that, at which point Chrome throws SecurityError. Rather than
   * failing the transfer, surface a button whose click supplies fresh
   * activation. The sender is blocked on our ack throughout, so nothing is
   * lost while the user decides.
   */
  const requestSink = useCallback(
    async (request: SinkRequest): Promise<FileSink> => {
      setMeta({ transferId: "", fileName: request.fileName, fileSize: request.fileSize });
      reset(request.fileSize);
      setPhase("transferring");
      start();

      // No File System Access API: stream into a browser download instead.
      // Lands in Downloads and cannot be resumed, which the UI states rather
      // than letting the user discover it after an hour.
      if (!canReceiveToDisk()) {
        return ServiceWorkerSink.open(request);
      }

      try {
        const sink = await FsaSink.create(
          await window.showSaveFilePicker!(savePickerOptions(request.fileName)),
        );
        checkpointRef.current = {
          sink,
          handle: sink.handle,
          meta: { transferId: "", fileName: request.fileName, fileSize: request.fileSize },
          at: 0,
        };
        return sink;
      } catch (err) {
        // A genuine cancel should end the transfer, not re-prompt forever.
        if (err instanceof DOMException && err.name === "AbortError") throw err;

        return await new Promise<FileSink>((resolve, reject) => {
          destinationRef.current = { resolve, reject };
          setPhase("needs-destination");
        });
      }
    },
    [reset, start],
  );

  const pickDestination = useCallback(async () => {
    const parked = destinationRef.current;
    if (!parked || !meta) return;
    try {
      const handle = await window.showSaveFilePicker!(savePickerOptions(meta.fileName));
      destinationRef.current = null;
      setPhase("transferring");
      parked.resolve(await FsaSink.create(handle));
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return; // let them retry
      destinationRef.current = null;
      parked.reject(err);
    }
  }, [meta]);

  const runAttempt = useCallback(async () => {
    // A `paired` can land while the previous attempt is still unwinding.
    if (attemptRef.current) {
      pendingRef.current = true;
      return;
    }
    attemptRef.current = true;

    const signaling = signalingRef.current;
    if (!signaling || !codeRef.current) {
      attemptRef.current = false;
      return;
    }

    transportRef.current?.close();

    try {
      const transport = new WebRtcTransport(signaling, codeRef.current, "receiver");
      transportRef.current = transport;
      const { control, data } = await transport.connect();

      void transport.getConnectionKind().then(setConnectionKind);
      void transport.getSafetyCode().then(setSafety);

      // abort() closed the previous writable to commit what had arrived, so a
      // continuation needs a freshly reopened one positioned at the offset.
      const pendingResume = resumeRef.current;
      const afterReload = reloadResumeRef.current;
      const resume = pendingResume
        ? {
            fromOffset: pendingResume.fromOffset,
            sink: await pendingResume.sink.reopen!(pendingResume.fromOffset),
          }
        : afterReload
          ? {
              fromOffset: afterReload.fromOffset,
              sink: await FsaSink.resume(afterReload.handle, afterReload.fromOffset),
            }
          : undefined;
      reloadResumeRef.current = null;

      if (resume) resumedRef.current = true;
      hasherRef.current?.close();
      const hasher = new StreamingHasher();
      hasherRef.current = hasher;

      const expected = await receiveFile(
        control,
        data,
        requestSink,
        (progress) => {
          report(progress.receivedBytes, progress.totalBytes);
          checkpoint(progress.receivedBytes);
        },
        { ...(resume ? { resume } : {}), onBytes: (chunk) => hasher.update(chunk) },
      );

      if (resumedRef.current || !expected) {
        setVerified("unverified");
      } else {
        setVerified((await hasher.digest()) === expected ? "ok" : "mismatch");
      }
      hasher.close();
      hasherRef.current = null;
      checkpointRef.current = null;
      void clearPending();

      stop();
      resumeRef.current = null;
      setPhase("done");
    } catch (err) {
      if (err instanceof TransferCancelled) {
        // A deliberate stop, not a fault. Do NOT enter the resume path - the
        // sender isn't coming back, and telling the user "reconnecting…"
        // forever would be a lie.
        transportRef.current?.close();
        transportRef.current = null;
        resumeRef.current = null;
        fail(
          err.by === "sender"
            ? "The sender cancelled the transfer. The partial file was discarded."
            : "You cancelled the transfer.",
        );
      } else if (err instanceof TransferInterrupted) {
        if (!err.sink.resumable) {
          // A browser download cannot be reopened or appended to once it ends,
          // so there is nothing to continue into. Say that plainly instead of
          // promising a reconnect that can never finish the file.
          transportRef.current?.close();
          transportRef.current = null;
          resumeRef.current = null;
          fail(
            "Connection lost. This browser can't resume a partial download — " +
              "ask the sender to start again.",
          );
        } else {
          // Bytes already on disk were committed by the pipeline before this
          // threw. Hold them and pull the pair back together.
          resumeRef.current = { fromOffset: err.bytesWritten, sink: err.sink };
          setMeta(err.meta);
          setPhase("reconnecting");
          // The receiver drives the retry because it owns the resume offset.
          // The delay lets the sender finish unwinding its own failed attempt
          // first, so the `paired` that follows isn't swallowed as a duplicate.
          setTimeout(() => signalingRef.current?.rejoin(), RECONNECT_DELAY_MS);
        }
      } else if (err instanceof DOMException && err.name === "AbortError") {
        transportRef.current?.close();
        transportRef.current = null;
        fail("Save cancelled — nothing was written.");
      } else {
        transportRef.current?.close();
        transportRef.current = null;
        fail(err instanceof Error ? err.message : String(err));
      }
    } finally {
      attemptRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        void runAttemptRef.current?.();
      }
    }
  }, [checkpoint, fail, report, requestSink, stop]);

  // Lets the finally block above re-enter without runAttempt depending on itself.
  const runAttemptRef = useRef<(() => Promise<void>) | null>(null);
  runAttemptRef.current = runAttempt;

  const connect = useCallback(
    async (explicitCode?: string) => {
    // Passed explicitly when opening a share link, where the code was just
    // resolved and the state update may not have landed yet.
    const code = (explicitCode ?? codeInput).trim();
    if (!/^\d{6}$/.test(code)) {
      setErrorMessage("Enter the 6-digit key shown on the sending device.");
      return;
    }
    // Either receive path will do. Gating on the File System Access API alone
    // would reject Firefox and Safari before the Service Worker fallback ever
    // got a chance to open.
    if (!canReceiveToDisk() && !canReceiveViaServiceWorker()) {
      fail("This browser can't receive files — try Chrome, Edge, Firefox or Safari.");
      return;
    }

    setErrorMessage(null);
    setPhase("connecting");
    codeRef.current = code;
    resumeRef.current = null;

    try {
      const config = await loadConfig();
      const signaling = new SignalingClient(config.signalingUrl);
      signalingRef.current = signaling;

      signaling.on("error", ({ message }) => fail(message));
      signaling.on("paired", () => {
        void runAttempt();
      });
      signaling.on("peer-left", () => {
        setPhase((prev) => {
          if (prev === "done" || prev === "error") return prev;
          return resumeRef.current ? "reconnecting" : prev;
        });
      });

      await signaling.connect();
      signaling.join(code, "receiver");
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
    },
    [codeInput, fail, runAttempt],
  );

  // Lets the share-link effect above call connect() without depending on
  // declaration order.
  const connectRef = useRef<((code?: string) => Promise<void>) | null>(null);
  connectRef.current = connect;

  const resetAll = useCallback(() => {
    transportRef.current?.close();
    transportRef.current = null;
    signalingRef.current?.leave();
    signalingRef.current?.close();
    signalingRef.current = null;
    resumeRef.current = null;
    destinationRef.current = null;
    codeRef.current = "";
    setCodeInput("");
    setMeta(null);
    setErrorMessage(null);
    setConnectionKind("unknown");
    setSafety(null);
    setVerified(null);
    resumedRef.current = false;
    hasherRef.current?.close();
    hasherRef.current = null;
    reset(0);
    setPhase("idle");
  }, [reset]);

  /** Tell the sender why we stopped, then tear down - see announceCancel. */
  const cancelTransfer = useCallback(() => {
    setConfirmingCancel(false);
    transportRef.current?.sendCancel({
      by: "receiver",
      reason: "The receiver cancelled the transfer.",
    });
    resetAll();
  }, [resetAll]);

  const inFlight = phase === "transferring" || phase === "reconnecting";

  // Only guards a live transfer - an idle tab closes without nagging.
  useUnloadGuard(inFlight);

  return (
    <div className="card">
      <AnimatePresence mode="wait">
        {phase === "idle" && (
          <motion.div key="idle" {...fade}>
            <h2 className="card-title">Receive</h2>
            <div className="relative mt-3">
              <input
                className="field pr-12"
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder="Input key"
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, ""))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void connect();
                }}
              />
              <button
                type="button"
                aria-label="Connect"
                onClick={() => void connect()}
                className="absolute inset-y-0 right-3 flex cursor-pointer items-center text-muted transition-colors hover:text-accent"
              >
                <DownloadIcon className="h-5 w-5" />
              </button>
            </div>
            {errorMessage && <p className="error mt-3">{errorMessage}</p>}

            {/* A transfer the last page load didn't finish. */}
            {pending && (
              <div className="resume-prompt mt-4 rounded-lg border border-accent/30 bg-accent/5 p-3.5">
                <p className="text-[13px] font-semibold text-ink">Unfinished transfer</p>
                <p className="muted mt-1">
                  {pending.fileName} — {formatBytes(pending.bytesWritten)} of{" "}
                  {formatBytes(pending.fileSize)} already saved.
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    className="btn-accent flex-1"
                    onClick={() => void resumePending()}
                  >
                    Resume
                  </button>
                  <button
                    type="button"
                    className="cursor-pointer rounded-md px-4 text-[14px] text-muted hover:text-subtle"
                    onClick={() => {
                      void clearPending();
                      setPending(null);
                    }}
                  >
                    Discard
                  </button>
                </div>
                <p className="muted mt-2 text-[11px]">
                  The sender must still have their tab open on the same key.
                </p>
              </div>
            )}
          </motion.div>
        )}

        {phase === "connecting" && (
          <motion.div key="connecting" {...fade}>
            <h2 className="card-title">Connecting…</h2>
            <p className="muted mt-1">Finding the sending device</p>
          </motion.div>
        )}

        {phase === "needs-destination" && (
          <motion.div key="needs-destination" {...fade} className="flex flex-col gap-4">
            <h2 className="card-title">Ready to receive</h2>
            <p className="muted">
              {meta?.fileName} · {formatBytes(meta?.fileSize ?? 0)}
            </p>
            <p className="muted">Choose where to save it. The sender is waiting for you.</p>
            <button type="button" className="btn-accent" onClick={() => void pickDestination()}>
              Choose where to save
            </button>
          </motion.div>
        )}

        {inFlight && (
          <motion.div key="receiving" {...fade} className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-3">
              <h2 className="card-title">
                {phase === "reconnecting" ? "Reconnecting…" : "Receiving…"}
              </h2>
              <button type="button" className="linkish" onClick={() => setConfirmingCancel(true)}>
                Cancel
              </button>
            </div>

            <ConnectionBadge kind={connectionKind} safety={safety} />

            <TransferProgress fileName={meta?.fileName ?? ""} snapshot={snapshot} />

            {phase === "reconnecting" && (
              <p className="muted text-center">
                Connection dropped — reconnecting to resume where it stopped…
              </p>
            )}
          </motion.div>
        )}

        {phase === "done" && (
          <motion.div key="done" {...fade} className="flex flex-col gap-4">
            <h2 className="card-title">Transfer complete</h2>
            <p className="muted">Saved as “{meta?.fileName}”.</p>

            {/*
              A hash mismatch is the one outcome that must not be quiet: the
              file looks finished and opens, it just isn't what was sent.
            */}
            {verified === "ok" && (
              <p className="verify-status text-[13px] font-semibold text-emerald-600">
                ✓ Verified — SHA-256 matches the sender
              </p>
            )}
            {verified === "mismatch" && (
              <p className="verify-status error">
                ⚠ The file does not match the sender’s checksum. It arrived corrupted — ask them to
                send it again.
              </p>
            )}
            {verified === "unverified" && (
              <p className="verify-status muted">
                Checksum not verified (the transfer resumed part-way).
              </p>
            )}

            <button type="button" className="btn-accent" onClick={resetAll}>
              Receive another
            </button>
          </motion.div>
        )}

        {phase === "error" && (
          <motion.div key="error" {...fade} className="flex flex-col gap-4">
            <h2 className="card-title">Receive</h2>
            <p className="error">{errorMessage}</p>
            <button type="button" className="btn-accent" onClick={resetAll}>
              Try again
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={confirmingCancel}
        title="Cancel this download?"
        body="The partial file already saved to disk will be kept, but the transfer will stop and the sender will be told you cancelled."
        confirmLabel="Cancel download"
        cancelLabel="Keep receiving"
        onConfirm={() => void cancelTransfer()}
        onDismiss={() => setConfirmingCancel(false)}
      />
    </div>
  );
}
