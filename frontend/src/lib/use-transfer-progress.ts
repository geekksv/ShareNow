import { useCallback, useEffect, useRef, useState } from "react";

export interface ProgressSnapshot {
  bytesDone: number;
  bytesTotal: number;
  speedBps: number;
}

/** Bar/percentage cadence - fast enough to look fluid. */
const FLUSH_INTERVAL_MS = 100;

/**
 * Speed/ETA cadence. Deliberately far slower than the bar: a throughput figure
 * rewritten ten times a second is unreadable even when every value is correct.
 */
const SPEED_INTERVAL_MS = 500;

/**
 * Smoothing factor for the throughput EMA, ~1s time constant at 100ms sampling.
 * Chunk delivery is inherently bursty - backpressure pauses the sender for
 * whole stretches - so an unsmoothed delta swings wildly and reads as broken.
 */
const SPEED_SMOOTHING = 0.1;

/**
 * Bridges the transfer pipelines' per-chunk progress callback into React state.
 *
 * The pipelines report once per 16 KiB chunk - roughly 6,400 times a second at
 * 100 MB/s. Calling setState at that rate would swamp the render loop and
 * freeze the page, which is the actual cause of the "UI freezes during a large
 * transfer" problem (WebRTC itself cannot be moved off the main thread, since
 * RTCPeerConnection does not exist in Web Workers).
 *
 * So `report` only writes to a ref - no render - and a timer publishes a
 * snapshot ten times a second, deriving speed from the delta between flushes.
 */
export function useTransferProgress() {
  const [snapshot, setSnapshot] = useState<ProgressSnapshot>({
    bytesDone: 0,
    bytesTotal: 0,
    speedBps: 0,
  });

  const latest = useRef({ bytesDone: 0, bytesTotal: 0 });
  const lastFlush = useRef({ at: 0, bytes: 0 });
  const running = useRef(false);
  const smoothedBps = useRef<number | null>(null);
  const lastSpeedPublish = useRef(0);

  const report = useCallback((bytesDone: number, bytesTotal: number) => {
    latest.current = { bytesDone, bytesTotal };
  }, []);

  const reset = useCallback((bytesTotal = 0) => {
    latest.current = { bytesDone: 0, bytesTotal };
    lastFlush.current = { at: performance.now(), bytes: 0 };
    smoothedBps.current = null;
    setSnapshot({ bytesDone: 0, bytesTotal, speedBps: 0 });
  }, []);

  const start = useCallback(() => {
    running.current = true;
    // Baselines speed against whatever is already transferred. On a resume
    // those bytes are already on disk, so counting them as new would report a
    // huge phantom burst on the first tick.
    lastFlush.current = { at: performance.now(), bytes: latest.current.bytesDone };
    smoothedBps.current = null;
    lastSpeedPublish.current = 0;
  }, []);

  const stop = useCallback(() => {
    running.current = false;
    // One final flush so the bar lands on the true total instead of freezing
    // up to 100ms short of it.
    const { bytesDone, bytesTotal } = latest.current;
    setSnapshot((prev) => ({ ...prev, bytesDone, bytesTotal, speedBps: 0 }));
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!running.current) return;
      const { bytesDone, bytesTotal } = latest.current;
      const now = performance.now();
      const elapsedSec = (now - lastFlush.current.at) / 1000;

      if (elapsedSec > 0) {
        const instant = Math.max(0, (bytesDone - lastFlush.current.bytes) / elapsedSec);
        smoothedBps.current =
          smoothedBps.current == null
            ? instant
            : smoothedBps.current + SPEED_SMOOTHING * (instant - smoothedBps.current);
      }
      lastFlush.current = { at: now, bytes: bytesDone };

      // The bar updates every tick; the speed figure is held steady between
      // publishes so it stays legible.
      const publishSpeed = now - lastSpeedPublish.current >= SPEED_INTERVAL_MS;
      if (publishSpeed) lastSpeedPublish.current = now;

      setSnapshot((prev) => ({
        bytesDone,
        bytesTotal,
        speedBps: publishSpeed ? (smoothedBps.current ?? 0) : prev.speedBps,
      }));
    }, FLUSH_INTERVAL_MS);

    return () => clearInterval(timer);
  }, []);

  return { snapshot, report, reset, start, stop };
}

/**
 * Decimal units (1 MB = 1,000,000 bytes), which is what file-transfer UIs and
 * macOS report, and what the sizes people compare against are quoted in. The
 * transfer itself is unaffected - this is presentation only.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  const value = bytes / 1000 ** exponent;
  return exponent === 0 ? `${Math.round(value)} B` : `${value.toFixed(2)} ${units[exponent]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.floor(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
