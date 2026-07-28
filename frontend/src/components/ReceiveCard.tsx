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
import { useTransferProgress } from "../lib/use-transfer-progress";
import { useUnloadGuard } from "../lib/use-unload-guard";
import { TransferProgress } from "./TransferProgress";
import { ConnectionBadge } from "./ConnectionBadge";
import { ConfirmDialog } from "./ConfirmDialog";
import { DownloadIcon } from "./icons";

type Phase = "idle" | "connecting" | "transferring" | "done" | "error";

/**
 * `startIn: "downloads"` opens the save dialog already pointing at Downloads.
 * Only reached on the rare browser with no Service Worker download path, since
 * the File System Access API cannot write a file without a picker at all.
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

  const { snapshot, report, reset, start, stop } = useTransferProgress();

  const signalingRef = useRef<SignalingClient | null>(null);
  const transportRef = useRef<WebRtcTransport | null>(null);
  const codeRef = useRef<string>("");
  const attemptRef = useRef(false);
  const pendingRef = useRef(false);
  const hasherRef = useRef<StreamingHasher | null>(null);
  // Optional ICE servers from config.json; undefined uses the built-in defaults.
  const iceServersRef = useRef<RTCIceServer[] | undefined>(undefined);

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
   * Opens the destination for an incoming file.
   *
   * The default everywhere is a Service Worker download: it streams straight
   * into the browser's Downloads folder with no save dialog — the same one-tap
   * behaviour as mobile Chrome — and works in every secure-context browser
   * (Chrome, Edge, Firefox, Safari). The File System Access save dialog is kept
   * only as a last resort for the rare browser with no Service Worker.
   */
  const requestSink = useCallback(
    async (request: SinkRequest): Promise<FileSink> => {
      setMeta({ transferId: "", fileName: request.fileName, fileSize: request.fileSize });
      reset(request.fileSize);
      setPhase("transferring");
      start();

      if (canReceiveViaServiceWorker()) {
        return ServiceWorkerSink.open(request);
      }
      // No Service Worker download available: fall back to the save dialog.
      return FsaSink.create(await window.showSaveFilePicker!(savePickerOptions(request.fileName)));
    },
    [reset, start],
  );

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
      const transport = new WebRtcTransport(
        signaling,
        codeRef.current,
        "receiver",
        iceServersRef.current,
      );
      transportRef.current = transport;
      const { control, data } = await transport.connect();

      void transport.getConnectionKind().then(setConnectionKind);
      void transport.getSafetyCode().then(setSafety);

      hasherRef.current?.close();
      const hasher = new StreamingHasher();
      hasherRef.current = hasher;

      const expected = await receiveFile(
        control,
        data,
        requestSink,
        (progress) => report(progress.receivedBytes, progress.totalBytes),
        { onBytes: (chunk) => hasher.update(chunk) },
      );

      setVerified(!expected ? "unverified" : (await hasher.digest()) === expected ? "ok" : "mismatch");
      hasher.close();
      hasherRef.current = null;

      stop();
      setPhase("done");
    } catch (err) {
      transportRef.current?.close();
      transportRef.current = null;
      if (err instanceof TransferCancelled) {
        fail(
          err.by === "sender"
            ? "The sender cancelled the transfer. The partial download was discarded."
            : "You cancelled the transfer.",
        );
      } else if (err instanceof TransferInterrupted) {
        // A download can't be reopened and appended to, so there is nothing to
        // continue into — the transfer starts over. Say so plainly.
        fail(
          "Connection lost — the transfer stopped before it finished. " +
            "Ask the sender to start it again.",
        );
      } else if (err instanceof DOMException && err.name === "AbortError") {
        fail("Save cancelled — nothing was written.");
      } else {
        fail(err instanceof Error ? err.message : String(err));
      }
    } finally {
      attemptRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        void runAttemptRef.current?.();
      }
    }
  }, [fail, report, requestSink, stop]);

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
      // would reject Firefox and Safari before the Service Worker path ever got
      // a chance to open.
      if (!canReceiveToDisk() && !canReceiveViaServiceWorker()) {
        fail("This browser can't receive files — try Chrome, Edge, Firefox or Safari.");
        return;
      }

      setErrorMessage(null);
      setPhase("connecting");
      codeRef.current = code;

      try {
        const config = await loadConfig();
        iceServersRef.current = config.iceServers;
        const signaling = new SignalingClient(config.signalingUrl);
        signalingRef.current = signaling;

        signaling.on("error", ({ message }) => fail(message));
        signaling.on("paired", () => {
          void runAttempt();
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
    codeRef.current = "";
    setCodeInput("");
    setMeta(null);
    setErrorMessage(null);
    setConnectionKind("unknown");
    setSafety(null);
    setVerified(null);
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

  const inFlight = phase === "transferring";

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

        {inFlight && (
          <motion.div key="receiving" {...fade} className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-3">
              <h2 className="card-title">Receiving…</h2>
              <button type="button" className="linkish" onClick={() => setConfirmingCancel(true)}>
                Cancel
              </button>
            </div>

            <ConnectionBadge kind={connectionKind} safety={safety} />

            <TransferProgress fileName={meta?.fileName ?? ""} snapshot={snapshot} />
          </motion.div>
        )}

        {phase === "done" && (
          <motion.div key="done" {...fade} className="flex flex-col gap-4">
            <h2 className="card-title">Transfer complete</h2>
            <p className="muted">Saved to your Downloads as “{meta?.fileName}”.</p>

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
                Checksum not verified (the sender didn’t provide one).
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
        body="The transfer will stop, the partial download will be discarded, and the sender will be told you cancelled."
        confirmLabel="Cancel download"
        cancelLabel="Keep receiving"
        onConfirm={() => void cancelTransfer()}
        onDismiss={() => setConfirmingCancel(false)}
      />
    </div>
  );
}
