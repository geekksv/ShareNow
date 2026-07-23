// Sending and receiving have genuinely different browser requirements, and
// conflating them cost Firefox and Safari the half of the app they can run.

/**
 * Sending works everywhere.
 *
 * The send path needs exactly one thing from the platform: a `File`. Drag-and-
 * drop and `<input type="file">` both produce one in every browser.
 * `showOpenFilePicker` is a nicer picker, not a requirement — treating it as
 * one is what previously locked non-Chromium browsers out of sending at all.
 */
export function canSendFiles(): boolean {
  return true;
}

/** True when the nicer Chromium picker is available for choosing a file. */
export function hasOpenFilePicker(): boolean {
  return typeof window !== "undefined" && typeof window.showOpenFilePicker === "function";
}

/**
 * Receiving straight to disk needs the File System Access API, and that
 * restriction is real.
 *
 * `showSaveFilePicker` → `createWritable()` → `seek()` is what lets the
 * receiver write each chunk into a real file at a byte offset. Without it a
 * browser can only accumulate the whole file in memory, which caps out a
 * couple of GB in, and `seek()` is also the only reason resume can work.
 * Firefox and Safari have never shipped it; there is no polyfill, because no
 * API can grant a page write access to arbitrary local files.
 */
export function canReceiveToDisk(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.showSaveFilePicker === "function"
  );
}

/** Service Worker streaming download — the fallback receive path. */
export function canReceiveViaServiceWorker(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof ReadableStream === "function" &&
    window.isSecureContext
  );
}
