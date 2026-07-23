// TypeScript's lib.dom already types FileSystemFileHandle, createWritable's
// `keepExistingData` option, and FileSystemWritableFileStream.seek(). The two
// entry-point pickers are the only part still missing, so this declares just
// those rather than restating the whole API.

interface OpenFilePickerOptions {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}

type WellKnownDirectory = "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos";

interface SaveFilePickerOptions {
  suggestedName?: string;
  /** Opens the dialog in this location. "downloads" is what we want here. */
  startIn?: WellKnownDirectory | FileSystemHandle;
  excludeAcceptAllOption?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}

interface Window {
  showOpenFilePicker?: (options?: OpenFilePickerOptions) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
}
