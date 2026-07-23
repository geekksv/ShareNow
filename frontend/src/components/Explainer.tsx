/**
 * "What is ShareNow?" — a full-bleed band below the cards.
 *
 * Deliberately not constrained to the send/receive column: the whole point is
 * the side-by-side comparison of the two routes a file can take, which needs
 * real horizontal room to read.
 */
export function Explainer() {
  return (
    <section className="relative mt-6 w-full py-14">
      <div className="mx-auto max-w-[1120px] px-6">
        <h2 className="text-center text-[28px] font-bold tracking-tight text-ink sm:text-[34px]">
          What is ShareNow?
        </h2>

        {/* The wide diagram needs real horizontal room. Below that, a
            horizontally-scrolling SVG just looks broken - almost nobody
            discovers the scroll - so narrow screens get a stacked version of
            the same comparison instead. */}
        <div className="hidden md:block">
          <Diagram />
        </div>
        <div className="md:hidden">
          <StackedComparison />
        </div>

        <div className="mx-auto mt-10 flex max-w-[62ch] flex-col gap-4 text-center">
          <p className="text-[15px] leading-relaxed text-subtle italic sm:text-[16px]">
            A free, independent peer-to-peer file transfer that runs entirely between the two
            browsers involved. Nothing is uploaded and nothing is stored online — close the tab and
            the transfer is gone.
          </p>
          <p className="text-[15px] leading-relaxed text-subtle italic sm:text-[16px]">
            Conventional services put your file on their servers first, so you inherit their size
            caps, their speeds, and their copy of it. Here your data stays in your own hands, which
            is where it should be.
          </p>
        </div>
      </div>
    </section>
  );
}

/** The same two routes, stacked for narrow screens. */
function StackedComparison() {
  return (
    <div className="mt-8 flex flex-col gap-3">
      <div className="rounded-lg border border-hairline bg-white/60 px-4 py-4">
        <p className="text-[15px] font-semibold text-subtle">Other services</p>
        <p className="mt-2 font-mono text-[13px] text-muted">You → their server → them</p>
        <ul className="muted mt-2 list-disc space-y-1 pl-5">
          <li>Size caps and upload quotas</li>
          <li>Speed limited to their servers</li>
          <li>Your file sits on their disks</li>
        </ul>
      </div>

      <div className="rounded-lg border border-accent/30 bg-accent/5 px-4 py-4">
        <p className="text-[15px] font-semibold text-accent">ShareNow</p>
        <p className="mt-2 font-mono text-[13px] text-subtle">You → them</p>
        <ul className="muted mt-2 list-disc space-y-1 pl-5">
          <li>No size or speed cap</li>
          <li>Direct, private connection</li>
          <li>Nothing stored anywhere</li>
        </ul>
      </div>
    </div>
  );
}

/**
 * Two routes, one picture: the long way up through somebody else's server, and
 * the direct one straight across.
 *
 * Inline SVG so it costs no requests and inherits the theme. It keeps a
 * minimum width and scrolls inside its own container on narrow screens rather
 * than shrinking the labels into illegibility.
 */
function Diagram() {
  return (
    <div className="mt-8 overflow-x-auto">
      <svg
        viewBox="0 0 1000 372"
        className="mx-auto h-auto w-full min-w-[640px] max-w-[840px]"
        fill="none"
        role="img"
        aria-label="Other services upload your file to their server and download it back down again, limited by their speed and size caps. ShareNow sends it directly from one device to the other."
      >
        {/*
          The two arc labels ride the curves via textPath rather than rotated
          <text> at hand-picked coordinates. Hand-tuned angles drift out of
          alignment the moment a curve is nudged - which is exactly how they
          ended up crossing their own arrows - whereas textPath is parallel to
          the path by construction, and `dy` lifts it clear of the stroke.
        */}
        <defs>
          <path id="sn-arc-up" d="M240 226 C 274 158, 352 122, 428 114" />
          <path id="sn-arc-down" d="M572 114 C 648 122, 726 158, 760 226" />
          {/* Invisible twins, offset along each arc's outward normal. The text
              rides these instead of the visible strokes: `dy` on a textPath is
              applied inconsistently across engines, whereas a parallel path
              puts the baseline exactly where intended every time. */}
          <path id="sn-arc-up-label" d="M230 212 C 264 144, 342 108, 418 100" />
          <path id="sn-arc-down-label" d="M582 100 C 658 108, 736 144, 770 212" />
        </defs>

        <use href="#sn-arc-up" stroke="var(--color-muted)" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M428 114 l -13.7 8.3 M428 114 l -15.1 -5.2" stroke="var(--color-muted)" strokeWidth="2.5" strokeLinecap="round" />

        <use href="#sn-arc-down" stroke="var(--color-muted)" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M760 226 l -12.5 -9.9 M760 226 l -0.4 -16" stroke="var(--color-muted)" strokeWidth="2.5" strokeLinecap="round" />

        <text className="fill-muted text-[14px] font-medium">
          <textPath href="#sn-arc-up-label" startOffset="44%" textAnchor="middle">
            Upload to server
          </textPath>
        </text>
        <text className="fill-muted text-[14px] font-medium">
          <textPath href="#sn-arc-down-label" startOffset="54%" textAnchor="middle">
            Download from server
          </textPath>
        </text>

        <text x="500" y="34" textAnchor="middle" className="fill-subtle text-[22px] font-bold">
          Third party
        </text>
        <text x="500" y="60" textAnchor="middle" className="fill-muted text-[13px]">
          Size caps, and speed limited to their servers
        </text>
        <text x="500" y="80" textAnchor="middle" className="fill-muted text-[13px]">
          Your file sits on their disks
        </text>

        {/* ---- the direct route ---- */}
        <text x="490" y="240" textAnchor="middle" className="fill-accent text-[22px] font-bold">
          ShareNow
        </text>
        <path
          d="M268 270 C 380 254, 604 254, 710 266"
          stroke="var(--color-accent)"
          strokeWidth="4"
          strokeLinecap="round"
        />
        <path d="M716 267 l -17.1 5.7 M716 267 l -15.4 -9.4" stroke="var(--color-accent)" strokeWidth="4" strokeLinecap="round" />

        <g transform="translate(404, 302)">
          <text x="0" y="0" className="fill-accent text-[16px] font-bold">∞</text>
          <text x="28" y="0" className="fill-subtle text-[13px] font-medium">No size or speed cap</text>
          <text x="0" y="22" className="fill-accent text-[16px] font-bold">⇄</text>
          <text x="28" y="22" className="fill-subtle text-[13px] font-medium">Direct, private connection</text>
        </g>

        <Device x={96} y={195} direction="up" />
        <Device x={774} y={195} direction="down" />

        <text x="161" y="348" textAnchor="middle" className="fill-muted text-[13px] font-medium">
          You
        </text>
        <text x="839" y="348" textAnchor="middle" className="fill-muted text-[13px] font-medium">
          Them
        </text>
      </svg>
    </div>
  );
}

function Device({ x, y, direction }: { x: number; y: number; direction: "up" | "down" }) {
  // Scaled down from its natural 180x134 so the arcs and their labels have
  // room to run above and between the two devices without colliding.
  return (
    <g transform={`translate(${x}, ${y}) scale(0.72)`}>
      {/* Ripples, echoing the reference's grounded look. */}
      <ellipse cx="90" cy="152" rx="128" ry="30" stroke="var(--color-accent)" strokeWidth="2" opacity="0.18" />
      <ellipse cx="90" cy="152" rx="96" ry="22" stroke="var(--color-accent)" strokeWidth="2" opacity="0.3" />

      <rect x="14" y="0" width="152" height="108" rx="10" stroke="var(--color-accent)" strokeWidth="6" />
      <path
        d="M0 134 h180 l-20 -22 h-140 z"
        stroke="var(--color-accent)"
        strokeWidth="6"
        strokeLinejoin="round"
        fill="var(--color-accent)"
        fillOpacity="0.08"
      />
      <path
        d="M90 30 v46 M90 30 l -17 17 M90 30 l 17 17"
        stroke="var(--color-accent)"
        strokeWidth="6"
        strokeLinecap="round"
        strokeLinejoin="round"
        transform={direction === "down" ? "rotate(180 90 53)" : undefined}
      />
    </g>
  );
}
