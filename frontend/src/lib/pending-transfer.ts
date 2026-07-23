import { get, set, del } from "idb-keyval";

const KEY = "sharenow:pending-receive";

export interface PendingTransfer {
  transferId: string;
  /** Pairing key, so the reloaded tab can rejoin the same room. */
  code: string;
  fileName: string;
  fileSize: number;
  /** Bytes genuinely committed to disk, never merely received. */
  bytesWritten: number;
  handle: FileSystemFileHandle;
  updatedAt: number;
}

/**
 * Survives a reload so a multi-hour transfer isn't lost to a closed tab.
 *
 * `idb-keyval` rather than `localforage`: localforage runs values through its
 * own serializer, which does not reliably round-trip a FileSystemFileHandle.
 * Keeping that handle intact *is* the feature — without it there is nothing to
 * reopen and append to, and the whole record is worthless. Raw IndexedDB
 * structured-clones the handle as-is.
 *
 * Only ever written for the File System Access sink. A Service Worker download
 * cannot be reopened, so persisting one would promise a resume that could
 * never happen.
 */
export async function savePending(entry: Omit<PendingTransfer, "updatedAt">): Promise<void> {
  try {
    await set(KEY, { ...entry, updatedAt: Date.now() } satisfies PendingTransfer);
  } catch {
    // Storage denied or full. Resume is a bonus, not worth failing over.
  }
}

export async function loadPending(): Promise<PendingTransfer | null> {
  try {
    const entry = (await get(KEY)) as PendingTransfer | undefined;
    if (!entry?.handle) return null;

    // Rooms are swept after ~2h paired; an older record can never re-pair, so
    // offering it would only produce a confusing failure.
    if (Date.now() - entry.updatedAt > 2 * 60 * 60 * 1000) {
      await clearPending();
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export async function clearPending(): Promise<void> {
  try {
    await del(KEY);
  } catch {
    // Nothing useful to do.
  }
}

/**
 * Re-acquire write permission for a stored handle.
 *
 * Must be called from a click. Chrome drops the grant when the page unloads
 * and will only re-prompt during user activation, which is precisely why the
 * resume flow is a button and cannot happen automatically on load.
 */
export async function ensureWritable(handle: FileSystemFileHandle): Promise<boolean> {
  const withPermission = handle as FileSystemFileHandle & {
    queryPermission?: (d: { mode: string }) => Promise<PermissionState>;
    requestPermission?: (d: { mode: string }) => Promise<PermissionState>;
  };
  try {
    if ((await withPermission.queryPermission?.({ mode: "readwrite" })) === "granted") return true;
    return (await withPermission.requestPermission?.({ mode: "readwrite" })) === "granted";
  } catch {
    return false;
  }
}
