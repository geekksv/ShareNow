import type { ConnectionKind } from "../lib/webrtc-transport";
import { GlobeIcon } from "./icons";

const LABEL: Record<ConnectionKind, { title: string; detail: string }> = {
  "direct-local": { title: "Direct connection", detail: "Same network · peer to peer" },
  "direct-nat": { title: "Direct connection", detail: "Peer to peer · nothing uploaded" },
  // Called out deliberately. The free Open Relay pool is shared worldwide and
  // will be slow, and it is the most likely explanation for an unaccountably
  // low transfer rate - the UI used to claim "Direct connection" here without
  // ever checking, which hid exactly that.
  relayed: { title: "Relayed connection", detail: "Slow — a direct path wasn't possible" },
  unknown: { title: "Connected", detail: "Peer to peer" },
};

export function ConnectionBadge({ kind }: { kind: ConnectionKind }) {
  const { title, detail } = LABEL[kind];
  const relayed = kind === "relayed";

  return (
    <div className="flex flex-col items-center gap-2">
      <div
        className={`flex h-14 w-14 items-center justify-center rounded-full ${
          relayed ? "bg-accent text-white" : "bg-ink text-white"
        }`}
      >
        <GlobeIcon className="h-7 w-7" />
      </div>
      <p className="text-[15px] font-medium text-ink">{title}</p>
      <p className={`text-[13px] ${relayed ? "font-medium text-accent" : "text-muted"}`}>{detail}</p>
    </div>
  );
}
