let revision = 0;
let channel: BroadcastChannel | null | undefined;
let persistenceBroken = false;

const REVISION_KEY = "chapterline:library-revision";

function persistedRevision(): number | null {
  if (persistenceBroken) return null;
  try {
    const storage = globalThis.localStorage;
    if (!storage) return null;
    const raw = storage.getItem(REVISION_KEY);
    return raw === null ? 0 : Number(raw) || 0;
  } catch {
    return null;
  }
}

export function librarySnapshotRevision(): number | null {
  return persistedRevision();
}

function changesChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  try {
    channel = new BroadcastChannel("chapterline:library-changed");
    channel.addEventListener("message", () => revision++);
  } catch {
    channel = null;
  }
  return channel;
}

export function libraryRevision(): number {
  changesChannel();
  return revision;
}

export function notifyLibraryChanged(): void {
  revision++;
  try {
    globalThis.localStorage?.setItem(REVISION_KEY, String((persistedRevision() ?? 0) + 1));
  } catch {
    persistenceBroken = true;
  }
  try {
    changesChannel()?.postMessage(null);
  } catch {}
}
