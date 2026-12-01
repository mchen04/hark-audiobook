import { openDB, type DBSchema } from "idb";

import type { LibraryBook } from "@/domain/library";
import type { PlayerBook } from "@/domain/player";
import type { TranscriptSentence } from "@/domain/transcript";
import { withKeyedLock } from "@/lib/keyed-lock";

const DATABASE_NAME = "chapterline-offline-v1";
export const MEDIA_CACHE = "chapterline-media-v2";

const BY_USER_INDEX_STORES = [
  "downloads",
  "deletions",
  "transcripts",
  "books",
  "playbackStates",
  "tags",
  "bookTags",
  "collections",
  "collectionBooks",
] as const;

export type OfflineBook = {
  key: string;
  userId: string;
  book: Omit<PlayerBook, "mediaUrl" | "coverUrl" | "coverThumbUrl">;
  offlineMediaUrl: string;
  offlineCoverUrl: string | null;
  offlineCoverThumbUrl?: string | null;
  byteSize: number;
  downloadedAt: string;
  mediaMissingSince?: string | null;
};

export class OfflineStorageUnavailableError extends Error {
  constructor() {
    super("This device's offline storage is temporarily unavailable.");
    this.name = "OfflineStorageUnavailableError";
  }
}

export type StoredChapterTranscript = {
  key: string;
  userId: string;
  bookId: string;
  chapterIndex: number;
  granularity: "word" | "sentence";
  sentences: TranscriptSentence[];
};

type MirrorMediaAsset = {
  originalFilename: string;
  mimeType: string;
  byteSize: number;
  fingerprint: string;
  fingerprintKind: string;
  renditionKey: string;
  durationMs: number;
};

export type MirrorBook = {
  key: string;
  userId: string;
  bookId: string;
  title: string;
  author: string;
  narrator: string | null;
  description: string | null;
  series: string | null;
  seriesPosition: string | null;
  chapterDiagnostic: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  media: MirrorMediaAsset | null;
  searchText: string;
  chaptersLoaded?: boolean;
};

export type MirrorChapter = {
  key: string;
  userId: string;
  bookId: string;
  position: number;
  title: string;
  startMs: number;
  endMs: number;
};

export type MirrorBookChapters = {
  key: string;
  userId: string;
  bookId: string;
  chaptersLoaded?: boolean;
  chapters: Array<Pick<MirrorChapter, "position" | "title" | "startMs" | "endMs">>;
};

export type MirrorLibrarySnapshot = {
  key: string;
  userId: string;
  revision: number;
  version: number;
  cursor: string | null;
  books: LibraryBook[];
  tags: string[];
  continueBook: LibraryBook | null;
};

export type MirrorPlaybackState = {
  key: string;
  userId: string;
  bookId: string;
  positionMs: number;
  playbackRate: number;
  completed: boolean;
  deviceId: string;
  deviceSequence: number;
  eventOccurredAt: string;
  playbackRateOccurredAt?: string;
  completedOccurredAt?: string;
  stateOccurredAt?: string;
  updatedAt: string;
};

export type MirrorTag = {
  key: string;
  userId: string;
  tagId: string;
  name: string;
};

export type MirrorBookTag = {
  key: string;
  userId: string;
  bookId: string;
  tagId: string;
};

export type MirrorCollection = {
  key: string;
  userId: string;
  collectionId: string;
  name: string;
  updatedAt: string;
};

export type MirrorCollectionBook = {
  key: string;
  userId: string;
  collectionId: string;
  bookId: string;
  position: number;
};

type MirrorPreferences = {
  userId: string;
  skipBackMs: number;
  skipForwardMs: number;
  smartRewind: boolean;
  autoplayNextInCollection: boolean;
  updatedAt: string;
};

export type MirrorListeningSession = {
  key: string;
  userId: string;
  sessionId: string;
  bookId: string;
  startedAt: string;
  endedAt: string;
  startPositionMs: number;
  endPositionMs: number;
  listenedMs: number;
};

export type MirrorSyncMeta = {
  userId: string;
  cursor: string;
  lastSyncedAt: string;
  replayAcknowledgements?: number;
};

export interface OfflineDatabase extends DBSchema {
  downloads: {
    key: string;
    value: OfflineBook;
  };
  transcripts: {
    key: string;
    value: StoredChapterTranscript;
  };
  deletions: {
    key: string;
    value: {
      key: string;
      userId: string;
      bookId: string;
      operationId?: string;
      offlineMediaUrl?: string;
      offlineCoverUrl?: string | null;
      offlineCoverThumbUrl?: string | null;
      clearPlaybackHistory?: boolean;
      completedAt?: number;
    };
  };
  cacheEntries: {
    key: string;
    value: { url: string; userId: string; bookId: string };
    indexes: { "by-user": string };
  };
  books: {
    key: string;
    value: MirrorBook;
  };
  chapters: {
    key: string;
    value: MirrorChapter;
    indexes: { "by-user-book": [string, string] };
  };
  bookChapters: {
    key: string;
    value: MirrorBookChapters;
  };
  librarySnapshots: {
    key: string;
    value: MirrorLibrarySnapshot;
  };
  playbackStates: {
    key: string;
    value: MirrorPlaybackState;
  };
  tags: {
    key: string;
    value: MirrorTag;
  };
  bookTags: {
    key: string;
    value: MirrorBookTag;
    indexes: { "by-user-book": [string, string] };
  };
  collections: {
    key: string;
    value: MirrorCollection;
  };
  collectionBooks: {
    key: string;
    value: MirrorCollectionBook;
    indexes: { "by-user-collection": [string, string] };
  };
  preferences: {
    key: string;
    value: MirrorPreferences;
  };
  listeningSessions: {
    key: string;
    value: MirrorListeningSession;
    indexes: { "by-user-book": [string, string] };
  };
  syncMeta: {
    key: string;
    value: MirrorSyncMeta;
  };
}

export type OfflineDb = Awaited<ReturnType<typeof database>>;

export function database() {
  return openDB<OfflineDatabase>(DATABASE_NAME, 8, {
    upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        db.createObjectStore("downloads", { keyPath: "key" });
      }
      if (oldVersion < 2) {
        db.createObjectStore("deletions", { keyPath: "key" });
      }
      if (oldVersion < 4) {
        const entries = db.createObjectStore("cacheEntries", { keyPath: "url" });
        entries.createIndex("by-user", "userId");
      }
      if (oldVersion < 6) {
        db.createObjectStore("transcripts", { keyPath: "key" });
      }
      if (oldVersion < 7) {
        db.createObjectStore("books", { keyPath: "key" });

        db.createObjectStore("chapters", { keyPath: "key" }).createIndex("by-user-book", [
          "userId",
          "bookId",
        ]);

        db.createObjectStore("playbackStates", { keyPath: "key" });
        db.createObjectStore("tags", { keyPath: "key" });

        const mirrorBookTags = db.createObjectStore("bookTags", { keyPath: "key" });
        mirrorBookTags.createIndex("by-user-book", ["userId", "bookId"]);

        db.createObjectStore("collections", { keyPath: "key" });

        const mirrorCollectionBooks = db.createObjectStore("collectionBooks", { keyPath: "key" });
        mirrorCollectionBooks.createIndex("by-user-collection", ["userId", "collectionId"]);

        db.createObjectStore("preferences", { keyPath: "userId" });

        db.createObjectStore("listeningSessions", { keyPath: "key" }).createIndex("by-user-book", [
          "userId",
          "bookId",
        ]);

        db.createObjectStore("syncMeta", { keyPath: "userId" });
      }
      if (oldVersion >= 1 && oldVersion < 5) {
        const downloads = transaction.objectStore("downloads");
        void downloads.openCursor().then(async function removeLegacyBookmarks(cursor) {
          if (!cursor) return;
          const record = cursor.value as OfflineBook & { bookmarks?: unknown };
          if ("bookmarks" in record) {
            const { bookmarks, ...clean } = record;
            void bookmarks;
            await cursor.update(clean);
          }
          await removeLegacyBookmarks(await cursor.continue());
        });
      }
      if (oldVersion < 8) {
        db.createObjectStore("bookChapters", { keyPath: "key" });
        db.createObjectStore("librarySnapshots", { keyPath: "key" });
        for (const name of BY_USER_INDEX_STORES) {
          if (!db.objectStoreNames.contains(name)) continue;
          const store = transaction.objectStore(name);
          if ((Array.from(store.indexNames) as string[]).includes("by-user"))
            store.deleteIndex("by-user");
        }
        const books = transaction.objectStore("books");
        if ((Array.from(books.indexNames) as string[]).includes("by-user-updated"))
          books.deleteIndex("by-user-updated");
      }
    },
  });
}

export function offlineBookKey(userId: string, bookId: string) {
  return `${userId}:${bookId}`;
}

export function mirrorKey(userId: string, ...parts: string[]) {
  return [userId, ...parts].join(":");
}

export function mirrorChapterKey(userId: string, bookId: string, position: number) {
  return mirrorKey(userId, bookId, String(position).padStart(6, "0"));
}

export function mirrorKeyTail(key: string) {
  return key.slice(key.lastIndexOf(":") + 1);
}

export function mirrorPrefixRange(...parts: string[]) {
  const prefix = `${parts.join(":")}:`;
  return IDBKeyRange.bound(prefix, `${prefix}￿`);
}

export function withMediaWriteLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  return withKeyedLock(`chapterline-media:${key}`, operation);
}
