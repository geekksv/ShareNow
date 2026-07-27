import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { THEMES, getTheme, setTheme as applyTheme } from "../lib/appearance";
import { CheckIcon, PaletteIcon } from "./icons";

/**
 * Header control for changing the accent palette.
 *
 * State is seeded from the DOM/localStorage (which the pre-paint script in
 * index.html has already applied), so the picker just reflects and mutates the
 * live choice - it is not the source of truth for what's on screen. The card
 * shape is fixed (Blob) and has no control.
 */
export function AppearancePicker() {
  const [open, setOpen] = useState(false);
  const [theme, setThemeState] = useState(getTheme);
  const rootRef = useRef<HTMLDivElement>(null);

  // Close on an outside click or Escape - expected for a popover.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const chooseTheme = (id: string) => {
    applyTheme(id);
    setThemeState(id);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label="Appearance"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-subtle transition-colors hover:bg-black/5 hover:text-ink"
      >
        <PaletteIcon className="h-5 w-5" />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            role="dialog"
            aria-label="Appearance settings"
            className="absolute right-0 z-40 mt-2 w-64 rounded-xl border border-hairline bg-white p-4 shadow-xl"
          >
            <p className="text-[12px] font-semibold uppercase tracking-wide text-muted">Colour</p>
            <div className="mt-2 grid grid-cols-6 gap-2">
              {THEMES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  aria-label={t.label}
                  aria-pressed={theme === t.id}
                  title={t.label}
                  onClick={() => chooseTheme(t.id)}
                  className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-white transition-transform hover:scale-110 ${
                    theme === t.id ? "ring-2 ring-ink ring-offset-2" : ""
                  }`}
                  style={{ backgroundColor: t.swatch }}
                >
                  {theme === t.id && <CheckIcon className="h-3.5 w-3.5" />}
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
