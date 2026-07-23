import { motion } from "framer-motion";
import { formatBytes, formatDuration, type ProgressSnapshot } from "../lib/use-transfer-progress";

interface Props {
  fileName: string;
  snapshot: ProgressSnapshot;
}

export function TransferProgress({ fileName, snapshot }: Props) {
  const { bytesDone, bytesTotal, speedBps } = snapshot;
  const pct = bytesTotal > 0 ? Math.min(100, (bytesDone / bytesTotal) * 100) : 0;
  const etaSec = speedBps > 0 ? (bytesTotal - bytesDone) / speedBps : Infinity;

  return (
    <div className="flex flex-col gap-3">
      <div className="relative h-9 w-full overflow-hidden rounded-full bg-field">
        <motion.div
          className="absolute inset-y-0 left-0 rounded-full bg-accent"
          initial={{ width: 0 }}
          animate={{ width: `${pct}%` }}
          // The value already arrives throttled at 10Hz, so a slow easing
          // would visibly lag the real transfer.
          transition={{ duration: 0.15, ease: "linear" }}
        />
        <span className="absolute inset-y-0 left-4 flex items-center text-[13px] font-semibold tabular-nums text-ink">
          {pct.toFixed(0)}%
        </span>
      </div>

      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="min-w-0 truncate text-muted">{fileName}</span>
        <span className="shrink-0 tabular-nums text-muted">
          <span className="font-semibold text-accent">{formatBytes(bytesDone)}</span> /{" "}
          {formatBytes(bytesTotal)}
        </span>
      </div>

      {/*
        Always rendered, never conditional. Mounting this row on `speedBps > 0`
        made it appear and disappear as throughput oscillated around zero,
        shifting the layout ten times a second - that was the flicker. Fixed
        widths keep digit changes from reflowing the row too.
      */}
      <div className="flex justify-between text-[12px] tabular-nums text-muted">
        <span className="min-w-[5.5rem]">{speedBps > 0 ? `${formatBytes(speedBps)}/s` : "—"}</span>
        <span className="min-w-[5.5rem] text-right">
          {speedBps > 0 ? `${formatDuration(etaSec)} left` : "estimating…"}
        </span>
      </div>
    </div>
  );
}
