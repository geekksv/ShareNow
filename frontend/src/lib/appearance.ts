// Runtime accent-palette switching.
//
// The whole look is accent-driven: one CSS variable, --color-accent, feeds
// every button, the code tiles, the QR panel, badges, the logo and the
// explainer. Tailwind v4 utilities compile to var(--color-accent), so
// overriding that variable on :root[data-theme] cascades into every existing
// utility with no markup change.
//
// The storage key here is duplicated by the inline pre-paint script in
// index.html, which applies the saved palette before React mounts to avoid a
// flash of the default. Keep them in sync.
//
// The card shape is fixed (Blob, baked into .card in index.css); there is no
// shape control, so nothing here deals with shape.

export const THEME_KEY = "sharenow:theme";

export interface ThemeOption {
  id: string;
  label: string;
  /** Swatch colour shown in the picker - the palette's accent. */
  swatch: string;
}

// Rose is the base :root, so it needs no data-theme attribute; the others are
// defined as :root[data-theme="…"] overrides in index.css.
export const THEMES: ThemeOption[] = [
  { id: "rose", label: "Rose", swatch: "#ff2d55" },
  { id: "lavender", label: "Light Purple", swatch: "#8b5cf6" },
  { id: "ocean", label: "Ocean", swatch: "#0284c7" },
  { id: "mint", label: "Mint", swatch: "#059669" },
  { id: "sunset", label: "Sunset", swatch: "#ea580c" },
  { id: "graphite", label: "Graphite", swatch: "#1f2937" },
];

export const DEFAULT_THEME = "rose";

const themeIds = new Set(THEMES.map((t) => t.id));

export function getTheme(): string {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    return stored && themeIds.has(stored) ? stored : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME; // storage blocked (private mode) - use the default
  }
}

export function setTheme(id: string): void {
  if (!themeIds.has(id)) return;
  document.documentElement.dataset.theme = id;
  try {
    localStorage.setItem(THEME_KEY, id);
  } catch {
    // Not persisted, but still applied for this session.
  }
}
