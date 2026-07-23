import { useCallback, useEffect, useRef, useState } from "react";
import { useDropzone } from "react-dropzone";
import { QRCodeSVG } from "qrcode.react";
import { AnimatePresence, motion } from "framer-motion";
import { loadConfig } from "../lib/config";
import { hasOpenFilePicker } from "../lib/env-support";
import { SignalingClient } from "../lib/signaling-client";
import { WebRtcTransport, type ConnectionKind } from "../lib/webrtc-transport";
import { sendFile, TransferCancelled } from "../lib/send-pipeline";
import { StreamingHasher } from "../lib/hasher";
import { useTransferProgress, formatBytes } from "../lib/use-transfer-progress";
import { useUnloadGuard } from "../lib/use-unload-guard";
import { TransferProgress } from "./TransferProgress";
import { ConnectionBadge } from "./ConnectionBadge";
import { ConfirmDialog } from "./ConfirmDialog";
import { BackIcon, LinkIcon, PlusIcon, SendIcon } from "./icons";

type Phase =
  | "idle"
  | "staged"
  | "waiting-code"
  | "waiting-peer"
  | "connecting"
  | "transferring"
  | "reconnecting"
  | "done"
  | "error";

/** Direct = lead with the typed key. Link = lead with a shareable URL. */
type Mode = "direct" | "link";

const fade = {
  initial: { opacity: 0, y: 6 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: -6 },
  transition: { duration: 0.18 },
};

function ModeTab({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-md py-2.5 text-[13px] font-semibold transition-colors ${
        active ? "bg-white text-ink shadow-sm" : "text-muted hover:text-subtle"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

/**
 * The share link, presented as the primary action.
 *
 * Uses the native share sheet where the browser offers one - on a phone that
 * is the difference between "copy this, now go find WhatsApp" and one tap -
 * and falls back to copy-to-clipboard everywhere else.
 */
function ShareLinkPanel({
  url,
  compact = false,
  onSwitch,
}: {
  url: string;
  compact?: boolean;
  onSwitch?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard blocked - the URL is on screen to select manually.
    }
  }, [url]);

  const share = useCallback(async () => {
    try {
      await navigator.share({ title: "ShareNow", text: "I'm sending you a file", url });
    } catch {
      // Dismissed, or no share target picked. Not an error.
    }
  }, [url]);

  if (compact) {
    return (
      <button type="button" className="linkish underline-offset-2 hover:underline" onClick={onSwitch}>
        or send a link instead
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2 rounded-lg border border-hairline bg-field px-3.5 py-3">
        <LinkIcon className="h-4 w-4 shrink-0 text-accent" />
        {/* Stable hook for tests, and it keeps the URL selectable by hand. */}
        <span className="share-link min-w-0 flex-1 truncate font-mono text-[13px] text-subtle">
          {url.replace(/^https?:\/\//, "")}
        </span>
      </div>

      <div className="flex gap-2">
        <button type="button" className="btn-accent flex-1" onClick={() => void copy()}>
          {copied ? "Copied ✓" : "Copy link"}
        </button>
        {canShare && (
          <button
            type="button"
            className="cursor-pointer rounded-md border border-hairline bg-white px-4 text-[14px] font-semibold text-subtle transition-colors hover:border-slate-300"
            onClick={() => void share()}
          >
            Share
          </button>
        )}
      </div>
    </div>
  );
}

export function SendCard() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [code, setCode] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [connectionKind, setConnectionKind] = useState<ConnectionKind>("unknown");
  const [safety, setSafety] = useState<string | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [linkToken, setLinkToken] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("direct");

  const { snapshot, report, reset, start, stop } = useTransferProgress();

  const signalingRef = useRef<SignalingClient | null>(null);
  const transportRef = useRef<WebRtcTransport | null>(null);
  const fileRef = useRef<File | null>(null);
  // Mirrored into a ref because the `paired` listener is registered before the
  // server has issued a code - a closure over the state variable would capture
  // null and never see the update.
  const codeRef = useRef<string | null>(null);
  // Stable for the lifetime of this file selection. Minting a new id per
  // connection would leave the receiver unable to match a resume to the
  // transfer it already has bytes on disk for.
  const transferIdRef = useRef<string>("");
  const attemptRef = useRef(false);
  const pendingRef = useRef(false);
  const sentAnythingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  // Set when *this* side initiates the stop, so the resulting AbortError isn't
  // mistaken for a network fault.
  const cancelledByUsRef = useRef(false);
  const hasherRef = useRef<StreamingHasher | null>(null);

  // Drives the "Expires in mm:ss" countdown while a code is on screen.
  useEffect(() => {
    if (expiresAt == null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const fail = useCallback((message: string) => {
    setPhase("error");
    setErrorMessage(message);
  }, []);

  const runAttempt = useCallback(async () => {
    // A `paired` can land while the previous attempt is still unwinding.
    // Dropping it would strand the transfer, so remember to re-run instead.
    if (attemptRef.current) {
      pendingRef.current = true;
      return;
    }
    attemptRef.current = true;

    const signaling = signalingRef.current;
    const currentFile = fileRef.current;
    const currentCode = codeRef.current;
    if (!signaling || !currentFile || !currentCode) {
      attemptRef.current = false;
      return;
    }

    // A stale transport keeps its signaling subscription alive and would race
    // the new one for every offer/answer/candidate.
    transportRef.current?.close();

    try {
      setPhase("connecting");
      const transport = new WebRtcTransport(signaling, currentCode, "sender");
      transportRef.current = transport;

      const { control, data } = await transport.connect();

      setPhase("transferring");
      start();

      // Reported rather than assumed - a relayed path is the likeliest cause
      // of an unexplained low transfer rate, and the badge used to claim
      // "Direct connection" without ever checking.
      void transport.getConnectionKind().then(setConnectionKind);
      void transport.getSafetyCode().then(setSafety);

      // Fresh hasher per attempt. A resumed attempt re-reads only the tail,
      // so its digest would describe part of the file - the receiver is told
      // as much and skips verification in that case.
      hasherRef.current?.close();
      const hasher = new StreamingHasher();
      hasherRef.current = hasher;

      abortRef.current = new AbortController();
      await sendFile(
        currentFile,
        transferIdRef.current,
        control,
        data,
        (progress) => {
          if (progress.sentBytes > 0) sentAnythingRef.current = true;
          report(progress.sentBytes, progress.totalBytes);
        },
        {
          maxMessageSize: transport.maxMessageSize,
          abortSignal: abortRef.current.signal,
          onBytes: (chunk) => hasher.update(chunk),
          digest: () => hasher.digest(),
        },
      );

      stop();
      setPhase("done");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof TransferCancelled) {
        // The receiver told us it stopped on purpose. Nobody is coming back,
        // so don't sit in a reconnect loop waiting for them.
        transportRef.current?.close();
        transportRef.current = null;
        fail("The receiver cancelled the transfer.");
      } else if (err instanceof DOMException && err.name === "AbortError") {
        // When we initiated the cancel, cancelTransfer still needs the
        // transport alive to flush the cancel notice to the peer - closing it
        // here would discard that message and the receiver would see nothing
        // but a dead channel, i.e. exactly the network fault we're trying to
        // distinguish this from. It owns the teardown instead.
        if (!cancelledByUsRef.current) {
          transportRef.current?.close();
          transportRef.current = null;
          fail("Transfer stopped.");
        }
      } else if (sentAnythingRef.current && /closed mid-transfer|disconnected/i.test(message)) {
        // Mid-flight drop with bytes already delivered: hold position and wait
        // for the peer to come back rather than discarding the progress. The
        // receiver keeps what it wrote and will ask us to resume from its offset.
        setPhase("reconnecting");
      } else {
        // Tear the transport down so the receiver sees a channel close and
        // reports failure, instead of waiting on chunks that never arrive.
        transportRef.current?.close();
        transportRef.current = null;
        fail(message);
      }
    } finally {
      attemptRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        void runAttemptRef.current?.();
      }
    }
  }, [fail, report, start, stop]);

  // Lets the finally block above re-enter without runAttempt depending on itself.
  const runAttemptRef = useRef<(() => Promise<void>) | null>(null);
  runAttemptRef.current = runAttempt;

  const stageFile = useCallback(
    (picked: File) => {
      setFile(picked);
      fileRef.current = picked;
      transferIdRef.current = crypto.randomUUID();
      sentAnythingRef.current = false;
      reset(picked.size);
      setErrorMessage(null);
      setPhase("staged");
    },
    [reset],
  );

  const beginTransfer = useCallback(async () => {
    if (!fileRef.current) return;
    setPhase("waiting-code");

    try {
      const config = await loadConfig();
      const signaling = new SignalingClient(config.signalingUrl);
      signalingRef.current = signaling;

      signaling.on("error", ({ message }) => fail(message));

      signaling.on("created", ({ code: issued, token, expiresInSec }) => {
        codeRef.current = issued;
        setCode(issued);
        setLinkToken(token);
        setExpiresAt(Date.now() + expiresInSec * 1000);
        setNow(Date.now());
        signaling.join(issued, "sender");
        setPhase("waiting-peer");
      });

      signaling.on("paired", () => {
        void runAttempt();
      });

      signaling.on("peer-left", () => {
        // Only meaningful if something is recoverable; otherwise the receiver
        // may simply be reconnecting and will ask us to resume.
        setPhase((prev) => {
          if (prev === "done" || prev === "error") return prev;
          return sentAnythingRef.current ? "reconnecting" : prev;
        });
      });

      await signaling.connect();
      signaling.createCode();
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }, [fail, runAttempt]);

  /**
   * Sending only ever needed a `File`, and every browser can produce one.
   * Chromium's picker is used when present purely because it is nicer; the
   * dropzone's plain file input is the universal path and is what lets
   * Firefox and Safari send at all.
   */
  const chooseFile = useCallback(async () => {
    if (!hasOpenFilePicker()) {
      openFileDialogRef.current?.();
      return;
    }
    try {
      const [handle] = await window.showOpenFilePicker!();
      stageFile(await handle.getFile());
    } catch {
      // User cancelled the picker - not an error worth surfacing.
    }
  }, [stageFile]);

  const onDrop = useCallback(
    (accepted: File[]) => {
      if (accepted[0]) stageFile(accepted[0]);
    },
    [stageFile],
  );

  // `open` is the fallback file dialog for browsers without
  // showOpenFilePicker. useFsAccessApi is off so react-dropzone doesn't try
  // the Chromium picker itself and re-introduce the same gap.
  // noClick stays on: the card is large, and a stray click anywhere on it
  // popping a file dialog is hostile.
  const { getRootProps, getInputProps, isDragActive, open } = useDropzone({
    onDrop,
    multiple: false,
    noClick: true,
    noKeyboard: true,
    useFsAccessApi: false,
  });

  // Held in a ref so chooseFile doesn't need `open` as a dependency, which
  // would re-create it on every render.
  const openFileDialogRef = useRef<(() => void) | null>(null);
  openFileDialogRef.current = open;

  /**
   * Announces the stop on the control channel *before* closing anything.
   *
   * Without this the receiver sees only a channel close, which is
   * indistinguishable from a network fault - it would commit its partial file
   * and sit in a reconnect loop waiting for a sender that is never coming back.
   */
  const announceCancel = useCallback(async () => {
    cancelledByUsRef.current = true;
    // Stop feeding the channel first, so the cancel isn't queued behind a
    // fresh wave of chunks and the drain below actually finishes.
    abortRef.current?.abort();
    await transportRef.current?.sendCancel({
      by: "sender",
      reason: "The sender cancelled the transfer.",
    });
  }, []);

  const resetAll = useCallback(() => {
    abortRef.current?.abort();
    transportRef.current?.close();
    transportRef.current = null;
    signalingRef.current?.leave();
    signalingRef.current?.close();
    signalingRef.current = null;
    fileRef.current = null;
    codeRef.current = null;
    sentAnythingRef.current = false;
    setFile(null);
    setCode(null);
    setLinkToken(null);
    setMode("direct");
    setExpiresAt(null);
    setErrorMessage(null);
    setConnectionKind("unknown");
    setSafety(null);
    hasherRef.current?.close();
    hasherRef.current = null;
    cancelledByUsRef.current = false;
    reset(0);
    setPhase("idle");
  }, [reset]);

  /** Cancel from the in-flight card: tell the peer why, then tear down. */
  const cancelTransfer = useCallback(async () => {
    setConfirmingCancel(false);
    await announceCancel();
    resetAll();
  }, [announceCancel, resetAll]);

  const copyCode = useCallback(async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard permission denied - the code is on screen regardless.
    }
  }, [code]);

  // Path-based, e.g. https://host/k7m2npq4r - short enough to paste anywhere
  // and, unlike the 6-digit key, large enough that a leaked-link guess attack
  // is hopeless. Opening it drops the receiver straight into the transfer.
  const shareUrl = linkToken ? `${window.location.origin}/${linkToken}` : "";
  const secondsLeft = expiresAt ? Math.max(0, Math.floor((expiresAt - now) / 1000)) : null;
  const expiryLabel =
    secondsLeft == null
      ? null
      : `${String(Math.floor(secondsLeft / 60)).padStart(2, "0")}:${String(secondsLeft % 60).padStart(2, "0")}`;

  const showingCode = phase === "waiting-code" || phase === "waiting-peer" || phase === "connecting";
  const inFlight = phase === "transferring" || phase === "reconnecting";

  // Only guards a live transfer - an idle tab closes without nagging.
  useUnloadGuard(inFlight);

  return (
    <div className="card" {...(phase === "idle" || phase === "staged" ? getRootProps() : {})}>
      <input {...getInputProps()} />

      <AnimatePresence mode="wait">
        {phase === "idle" && (
          <motion.div key="idle" {...fade}>
            <h2 className="card-title">Send</h2>
            <div
              className={`mt-2 flex min-h-[150px] flex-col items-center justify-center gap-3 rounded-lg transition-colors ${
                isDragActive ? "bg-accent/5 ring-2 ring-accent/30" : ""
              }`}
            >
              <button
                type="button"
                aria-label="Choose file"
                onClick={chooseFile}
                className="cursor-pointer rounded-full p-2 text-accent transition-transform hover:scale-110"
              >
                <PlusIcon className="h-10 w-10" />
              </button>
              <p className="muted">{isDragActive ? "Drop it here" : "Drag a file here, or click +"}</p>
            </div>
          </motion.div>
        )}

        {phase === "staged" && file && (
          <motion.div key="staged" {...fade} className="flex flex-col gap-4">
            <div className="flex items-start gap-3">
              <button
                type="button"
                aria-label="Choose file"
                onClick={chooseFile}
                className="cursor-pointer pt-0.5 text-accent transition-transform hover:scale-110"
              >
                <PlusIcon className="h-6 w-6" />
              </button>
              <div className="min-w-0 flex-1">
                <h2 className="card-title">Add more</h2>
                <p className="muted mt-0.5">Total 1 file · {formatBytes(file.size)}</p>
              </div>
              <button type="button" className="linkish pt-1" onClick={resetAll}>
                Reset
              </button>
            </div>

            <div className="min-h-[150px] rounded-md bg-[#fafafa] p-3.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="truncate text-[13px] text-subtle">{file.name}</span>
                <span className="shrink-0 text-[13px] tabular-nums text-muted">
                  {formatBytes(file.size)}
                </span>
              </div>
            </div>

            {/*
              Two real modes, both peer-to-peer - they differ only in what the
              waiting screen leads with. Email is deliberately absent rather
              than shown disabled: delivering a file by email would mean the
              server holding it, which is the one thing this architecture rules
              out, so a greyed-out tab would only advertise something that can
              never exist here.
            */}
            <div className="grid grid-cols-2 gap-2 rounded-lg bg-field p-1">
              <ModeTab
                active={mode === "direct"}
                onClick={() => setMode("direct")}
                icon={<SendIcon className="h-4 w-4" />}
                label="Direct"
              />
              <ModeTab
                active={mode === "link"}
                onClick={() => setMode("link")}
                icon={<LinkIcon className="h-4 w-4" />}
                label="Link"
              />
            </div>
            <p className="muted -mt-2 text-center">
              {mode === "direct"
                ? "They type a 6-digit key on the other device."
                : "Send them a link — one tap and the transfer starts."}
            </p>

            <button type="button" className="btn-accent" onClick={() => void beginTransfer()}>
              Send
            </button>
          </motion.div>
        )}

        {showingCode && (
          <motion.div key="code" {...fade} className="flex flex-col gap-4">
            <div className="flex items-start gap-3">
              <button
                type="button"
                aria-label="Back"
                onClick={resetAll}
                className="cursor-pointer pt-1 text-ink transition-opacity hover:opacity-60"
              >
                <BackIcon className="h-5 w-5" />
              </button>
              <div className="min-w-0 flex-1">
                <h2 className="card-title">
                  {phase === "connecting" ? "Connecting…" : "Waiting…"}
                </h2>
                <p className="muted mt-1">
                  {mode === "link"
                    ? "Send them this link to start the transfer"
                    : "Enter the 6-digit key on the receiving device"}
                </p>
                {expiryLabel && (
                  <p className="muted mt-0.5">
                    Expires in <span className="font-semibold text-accent">{expiryLabel}</span>
                  </p>
                )}
              </div>
            </div>

            {/*
              Both modes show the key and the link - they are two doors into the
              same room, and hiding one would just make people ask where it
              went. The mode only decides which one leads.
              The .code element's textContent is exactly the six digits.
            */}
            {mode === "direct" ? (
              <>
                <div className="code">
                  {(code ?? "······").split("").map((digit, i) => (
                    <span key={i} className="code-digit">
                      {digit}
                    </span>
                  ))}
                </div>
                {code && (
                  <button type="button" className="linkish" onClick={copyCode}>
                    {copied ? "Key copied" : "Copy key"}
                  </button>
                )}
                {shareUrl && <ShareLinkPanel url={shareUrl} compact onSwitch={() => setMode("link")} />}
              </>
            ) : (
              <>
                {shareUrl ? (
                  <ShareLinkPanel url={shareUrl} />
                ) : (
                  <p className="muted text-center">Generating link…</p>
                )}
                <div className="flex flex-col items-center gap-1.5">
                  <p className="muted">or have them type this key</p>
                  <div className="code w-full">
                    {(code ?? "······").split("").map((digit, i) => (
                      <span key={i} className="code-digit !py-2 !text-[19px]">
                        {digit}
                      </span>
                    ))}
                  </div>
                </div>
              </>
            )}

            {code && shareUrl && mode === "link" && (
              <div className="flex flex-col items-center gap-3">
                <div className="rounded-xl bg-white p-3 shadow-sm ring-1 ring-hairline">
                  <QRCodeSVG value={shareUrl} size={132} />
                </div>
                <p className="muted">or scan this on a phone</p>
              </div>
            )}
          </motion.div>
        )}

        {inFlight && (
          <motion.div key="sending" {...fade} className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-3">
              <h2 className="card-title">
                {phase === "reconnecting" ? "Reconnecting…" : "Sending…"}
              </h2>
              <button type="button" className="linkish" onClick={() => setConfirmingCancel(true)}>
                Cancel
              </button>
            </div>

            <ConnectionBadge kind={connectionKind} safety={safety} />

            <TransferProgress fileName={file?.name ?? ""} snapshot={snapshot} />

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
            <p className="muted">{file?.name} was delivered to the other device.</p>
            <button type="button" className="btn-accent" onClick={resetAll}>
              Send another
            </button>
          </motion.div>
        )}

        {phase === "error" && (
          <motion.div key="error" {...fade} className="flex flex-col gap-4">
            <h2 className="card-title">Send</h2>
            <p className="error">{errorMessage}</p>
            <button type="button" className="btn-accent" onClick={resetAll}>
              Try again
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <ConfirmDialog
        open={confirmingCancel}
        title="Cancel this transfer?"
        body="The file will stop sending and the other device will be told you cancelled. You'll have to start over."
        confirmLabel="Cancel transfer"
        cancelLabel="Keep sending"
        onConfirm={() => void cancelTransfer()}
        onDismiss={() => setConfirmingCancel(false)}
      />
    </div>
  );
}
