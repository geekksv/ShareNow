import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { loadConfig } from "../lib/config";
import { SignalingClient } from "../lib/signaling-client";
import { WebRtcTransport, type ConnectionKind } from "../lib/webrtc-transport";
import { receiveFile, TransferInterrupted, type TransferMeta } from "../lib/receive-pipeline";
import { TransferCancelled } from "../lib/send-pipeline";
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

  const { snapshot, report, reset, start, stop } = useTransferProgress();

  const signalingRef = useRef<SignalingClient | null>(null);
  const transportRef = useRef<WebRtcTransport | null>(null);
  const codeRef = useRef<string>("");
  const attemptRef = useRef(false);
  const pendingRef = useRef(false);
  // Survives across reconnects: the handle is what makes it possible to reopen
  // the same file and append, instead of starting a second download.
  const resumeRef = useRef<{ fromOffset: number; handle: FileSystemFileHandle } | null>(null);
  // Parked resolver for the manual save-location prompt (see requestDestination).
  const destinationRef = useRef<{
    resolve: (handle: FileSystemFileHandle) => void;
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

  const fail = useCallback((message: string) => {
    setPhase("error");
    setErrorMessage(message);
  }, []);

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
  const requestDestination = useCallback(
    async (incoming: TransferMeta): Promise<FileSystemFileHandle> => {
      setMeta(incoming);
      reset(incoming.fileSize);
      setPhase("transferring");
      start();

      try {
        return await window.showSaveFilePicker!(savePickerOptions(incoming.fileName));
      } catch (err) {
        // A genuine cancel should end the transfer, not re-prompt forever.
        if (err instanceof DOMException && err.name === "AbortError") throw err;

        return await new Promise<FileSystemFileHandle>((resolve, reject) => {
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
      parked.resolve(handle);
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

      await receiveFile(
        control,
        data,
        requestDestination,
        (progress) => report(progress.receivedBytes, progress.totalBytes),
        resumeRef.current ? { resume: resumeRef.current } : {},
      );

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
        // Bytes already on disk were committed by the pipeline before this
        // threw. Hold them and pull the pair back together.
        resumeRef.current = { fromOffset: err.bytesWritten, handle: err.handle };
        setMeta(err.meta);
        setPhase("reconnecting");
        // The receiver drives the retry because it owns the resume offset. The
        // delay lets the sender finish unwinding its own failed attempt first,
        // so the `paired` that follows isn't swallowed as a duplicate.
        setTimeout(() => signalingRef.current?.rejoin(), RECONNECT_DELAY_MS);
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
  }, [fail, report, requestDestination, stop]);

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
    if (!window.showSaveFilePicker) {
      fail("This browser doesn't support the File System Access API.");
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

            <ConnectionBadge kind={connectionKind} />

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
