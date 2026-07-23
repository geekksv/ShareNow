// The File System Access API is what lets both sides stream a 100GB file
// to/from disk without ever holding it in memory. It is Chromium-only, so
// Firefox/Safari get an explicit banner rather than a fallback that would
// quietly cap out at a few GB and break resume entirely.

export function supportsFileSystemAccess(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.showSaveFilePicker === "function" &&
    typeof window.showOpenFilePicker === "function"
  );
}
