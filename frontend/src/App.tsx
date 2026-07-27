import { SendCard } from "./components/SendCard";
import { ReceiveCard } from "./components/ReceiveCard";
import { Explainer } from "./components/Explainer";
import { AppearancePicker } from "./components/AppearancePicker";
import { LogoMark } from "./components/icons";
import { canReceiveToDisk, canReceiveViaServiceWorker } from "./lib/env-support";

export default function App() {
  // Sending works in every browser. Receiving needs either the File System
  // Access API (Chromium) or the Service Worker download fallback, so the
  // banner only appears when neither is available - which is far rarer than
  // the blanket "needs Chrome/Edge" message it replaces.
  const canReceive = canReceiveToDisk() || canReceiveViaServiceWorker();

  return (
    <div className="relative min-h-dvh overflow-hidden">
      {/* Decorative arcs echoing the reference's background flourish. Purely
          ornamental, so hidden from assistive tech and non-interactive. */}
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full text-white/70"
        preserveAspectRatio="xMidYMid slice"
        viewBox="0 0 1200 800"
        fill="none"
      >
        <path d="M-100 620C180 620 420 470 520 300 620 130 840 40 1300 60" stroke="currentColor" strokeWidth="1.5" />
        <path d="M-100 720C220 720 470 560 590 380 710 200 960 110 1300 140" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="742" cy="600" r="46" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="1010" cy="238" r="90" stroke="currentColor" strokeWidth="1.5" />
      </svg>

      {/* No panel of its own - it sits directly on the page wash so the whole
          page reads as one surface. */}
      <header className="relative">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2.5 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <LogoMark className="h-8 w-8 shrink-0 text-accent" />
            {/* leading-none + items-center is what actually lines the wordmark
                up with the mark: the icon has no text baseline to align to, so
                centring on the cross-axis is the only thing that stays true
                across font sizes. */}
            <span className="text-[21px] font-bold leading-none tracking-tight text-ink">
              Share<span className="text-accent">Now</span>
            </span>
          </div>
          <AppearancePicker />
        </div>
      </header>

      <main className="relative mx-auto flex w-full max-w-[400px] flex-col gap-4 px-4 py-10">
        {!canReceive && (
          <div className="error">
            This browser can send files, but can’t receive them — it supports neither the File
            System Access API nor Service Worker downloads. Use Chrome, Edge, Firefox or Safari to
            receive.
          </div>
        )}

        <SendCard />
        <ReceiveCard />
      </main>

      {/* Outside <main>'s narrow column on purpose - the comparison needs the
          full tab width to be readable. */}
      <Explainer />

      <footer className="relative px-6 py-8">
        <p className="muted mx-auto max-w-[60ch] text-center leading-relaxed">
          Both devices need to be online at the same time. Sending works in any browser; Chrome and
          Edge additionally get resumable, choose-your-own-location downloads.
        </p>
      </footer>
    </div>
  );
}
