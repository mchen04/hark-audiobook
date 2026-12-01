import type { IDBPTransaction } from "idb";

import {
  assertAccountWritable,
  isAccountDeletionFenced,
  subscribeAccountDeletionFence,
} from "@/lib/account-deletion-fence";
import { selectContinueBook, type LibraryBook } from "@/domain/library";
import type { PlayerBook } from "@/domain/player";
import { librarySnapshotRevision, notifyLibraryChanged } from "./library-revision";
import { liveBookDigest } from "./live-book-digest";
import type { MediaFingerprintKind } from "@/lib/media-fingerprint";
import { listLocalPlaybackStates } from "@/lib/playback-core";
import {
  applyPendingProgressNormalizations,
  applyPendingProgressNormalizationsForUser,
} from "@/lib/offline-sync/normalizations";

import {
  database,
  mirrorKey,
  mirrorKeyTail,
  mirrorPrefixRange,
  type MirrorBook,
  type MirrorBookChapters,
  type MirrorBookTag,
  type MirrorCollection,
  type MirrorCollectionBook,
  type MirrorListeningSession,
  type MirrorPlaybackState,
  type MirrorSyncMeta,
  type MirrorTag,
  type OfflineDatabase,
} from "./db";
import type { PullBatch, PulledBook, PulledPlaybackState, PulledTag } from "./sync-protocol";
import { listQueuedMutations } from "@/lib/offline-sync/queue";
import { withBookProjectionLock } from "@/lib/offline-sync/locks";
import { replayAcknowledgements } from "@/lib/offline-sync/sequences";
import { mirrorPatchFor } from "./outbox";

export type MirrorStoreName =
  | "downloads"
  | "books"
  | "chapters"
  | "bookChapters"
  | "librarySnapshots"
  | "playbackStates"
  | "tags"
  | "bookTags"
  | "collections"
  | "collectionBooks"
  | "preferences"
  | "listeningSessions"
  | "syncMeta";

const MIRROR_STORES: MirrorStoreName[] = [
  "downloads",
  "books",
  "chapters",
  "bookChapters",
  "librarySnapshots",
  "playbackStates",
  "tags",
  "bookTags",
  "collections",
  "collectionBooks",
  "preferences",
  "listeningSessions",
  "syncMeta",
];

type MirrorTransaction = IDBPTransaction<OfflineDatabase, MirrorStoreName[], "readwrite">;

const LIBRARY_SNAPSHOT_VERSION = 1;

export type MirrorPlayerBook = {
  playerBook: PlayerBook;
  mediaFingerprint: string;
  mediaFingerprintKind: MediaFingerprintKind | null;
  mediaRenditionKey: string;
  byteSize: number;
  sourceFilename: string;
  sourceMimeType: string;
};

export class LiveBookSetChangedError extends Error {
  constructor() {
    super("The device's books changed while the pull was in flight.");
  }
}

export async function applyPullBatch(
  userId: string,
  batch: PullBatch,
  digestedBookIds?: readonly string[],
  signal?: AbortSignal,
  acknowledged?: number,
  options: { chaptersLoaded?: boolean } = {},
): Promise<boolean> {
  return withBookProjectionLock(userId, () =>
    applyPullBatchUnlocked(userId, batch, digestedBookIds, signal, acknowledged, options),
  );
}

async function applyPullBatchUnlocked(
  userId: string,
  batch: PullBatch,
  digestedBookIds?: readonly string[],
  signal?: AbortSignal,
  acknowledged?: number,
  options: { chaptersLoaded?: boolean } = {},
): Promise<boolean> {
  signal?.throwIfAborted();
  assertAccountWritable(userId);
  const pending = await listQueuedMutations(userId);
  const imports = new Set(
    pending.filter((row) => row.kind === "import").map((row) => String(row.payload.bookId)),
  );
  const projected = pending.filter((row) =>
    ["metadata", "archive", "tag", "collection"].includes(row.kind),
  );
  const protectedBooks = new Set(
    projected.map((row) => (row.kind === "collection" ? String(row.payload.bookId) : row.entityId)),
  );
  const db = await database();
  const acknowledgements = await replayAcknowledgements(userId);
  const expected = acknowledged ?? (await db.get("syncMeta", userId))?.replayAcknowledgements ?? 0;
  signal?.throwIfAborted();
  if (expected !== acknowledgements) return false;
  const transaction = db.transaction(MIRROR_STORES, "readwrite");
  const onAbort = () => abortQuietly(transaction);
  signal?.addEventListener("abort", onAbort, { once: true });
  const unsubscribe = subscribeAccountDeletionFence(() => {
    if (isAccountDeletionFenced(userId)) abortQuietly(transaction);
  });

  try {
    const current = await transaction.objectStore("syncMeta").get(userId);
    if (current && orderedCursor(current.cursor) > orderedCursor(batch.cursor)) {
      await transaction.done;
      return true;
    }
    await clearBookAggregates(transaction, userId, batch.books, options.chaptersLoaded !== false);
    await writeBookAggregates(transaction, userId, batch.books, options.chaptersLoaded !== false);
    await writePlaybackStates(transaction, userId, batch);
    if (batch.complete) {
      await replaceTags(
        transaction,
        userId,
        batch,
        new Set(
          projected.filter((row) => row.kind === "tag").map((row) => String(row.payload.tagId)),
        ),
      );
      await replaceCollections(
        transaction,
        userId,
        batch,
        new Set(projected.filter((row) => row.kind === "collection").map((row) => row.entityId)),
      );
      await writePreferences(transaction, userId, batch);
      await writeListeningSessions(transaction, userId, batch);
    }
    await applyTombstones(transaction, userId, batch, digestedBookIds, protectedBooks, imports);
    for (const mutation of projected) await mirrorPatchFor(mutation)?.(transaction);

    const meta: MirrorSyncMeta = {
      userId,
      cursor: batch.cursor,
      lastSyncedAt: new Date().toISOString(),
      replayAcknowledgements: acknowledgements,
    };
    await transaction.objectStore("syncMeta").put(meta);

    assertAccountWritable(userId);
    await transaction.done;
    notifyLibraryChanged();
    return true;
  } catch (error) {
    abortQuietly(transaction);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    unsubscribe();
  }
}

function orderedCursor(cursor: string): string {
  return cursor.replace(
    /(?:\.(\d{1,6}))?Z$/,
    (_match, fraction: string | undefined) => `.${(fraction ?? "").padEnd(6, "0")}Z`,
  );
}

function abortQuietly(transaction: MirrorTransaction): void {
  void transaction.done.catch(() => undefined);
  try {
    transaction.abort();
  } catch {}
}

async function clearBookAggregates(
  transaction: MirrorTransaction,
  userId: string,
  books: PulledBook[],
  withChapters: boolean,
): Promise<void> {
  const chapters = transaction.objectStore("chapters");
  const bookChapters = transaction.objectStore("bookChapters");
  const bookTags = transaction.objectStore("bookTags");
  const counts = await Promise.all([
    withChapters ? chapters.count() : 0,
    withChapters ? bookChapters.count() : 0,
    bookTags.count(),
  ]);
  if (counts.every((count) => count === 0)) return;
  await Promise.all(
    books.flatMap((book) => [
      ...(withChapters
        ? [
            chapters.delete(mirrorPrefixRange(userId, book.id)),
            bookChapters.delete(mirrorKey(userId, book.id)),
          ]
        : []),
      bookTags.delete(mirrorPrefixRange(userId, book.id)),
    ]),
  );
}

async function writeBookAggregates(
  transaction: MirrorTransaction,
  userId: string,
  books: PulledBook[],
  chaptersLoaded: boolean,
): Promise<void> {
  const store = transaction.objectStore("books");
  const bookChapters = transaction.objectStore("bookChapters");
  const bookTags = transaction.objectStore("bookTags");
  await Promise.all(
    books.flatMap((book) => {
      const record: MirrorBook = {
        key: mirrorKey(userId, book.id),
        userId,
        bookId: book.id,
        title: book.title,
        author: book.author,
        narrator: book.narrator,
        description: book.description,
        series: book.series,
        seriesPosition: book.seriesPosition,
        chapterDiagnostic: book.chapterDiagnostic,
        archivedAt: book.archivedAt,
        createdAt: book.createdAt,
        updatedAt: book.updatedAt,
        media: book.media
          ? { ...book.media, renditionKey: book.media.renditionKey || "source-v1" }
          : null,
        searchText: searchTextFor(book),
        chaptersLoaded,
      };
      const chapterRows: MirrorBookChapters["chapters"] = book.chapters.map((chapter) => ({
        position: chapter.position,
        title: chapter.title,
        startMs: chapter.startMs,
        endMs: chapter.endMs,
      }));
      const edgeRows: MirrorBookTag[] = book.tagIds.map((tagId) => ({
        key: mirrorKey(userId, book.id, tagId),
        userId,
        bookId: book.id,
        tagId,
      }));
      return [
        store.put(record),
        ...(chapterRows.length > 0
          ? [
              bookChapters.put({
                key: mirrorKey(userId, book.id),
                userId,
                bookId: book.id,
                chaptersLoaded,
                chapters: chapterRows,
              }),
            ]
          : []),
        ...edgeRows.map((edge) => bookTags.put(edge)),
      ];
    }),
  );
}

function searchTextFor(book: PulledBook): string {
  return [book.title, book.author, book.narrator || "", book.series || ""].join(" ").toLowerCase();
}

async function writePlaybackStates(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
): Promise<void> {
  const states = transaction.objectStore("playbackStates");
  const downloads = transaction.objectStore("downloads");
  const downloadKeys = new Set(await downloads.getAllKeys(mirrorPrefixRange(userId)));
  await Promise.all(
    batch.playbackStates.map(async (state) => {
      const key = mirrorKey(userId, state.bookId);
      const playbackRateOccurredAt =
        state.playbackRateOccurredAt ?? state.stateOccurredAt ?? state.eventOccurredAt;
      const completedOccurredAt =
        state.completedOccurredAt ?? state.stateOccurredAt ?? state.eventOccurredAt;
      const record: MirrorPlaybackState = {
        key,
        userId,
        bookId: state.bookId,
        positionMs: state.positionMs,
        playbackRate: state.playbackRate,
        completed: state.completed,
        deviceId: state.deviceId,
        deviceSequence: state.deviceSequence,
        eventOccurredAt: state.eventOccurredAt,
        playbackRateOccurredAt,
        completedOccurredAt,
        stateOccurredAt: state.stateOccurredAt ?? state.eventOccurredAt,
        updatedAt: state.updatedAt,
      };
      await states.put(record);
      if (!downloadKeys.has(key)) return;
      const download = await downloads.get(key);
      if (!download) return;
      await downloads.put({
        ...download,
        book: {
          ...download.book,
          initialPositionMs: state.positionMs,
          initialProgressOccurredAt: state.eventOccurredAt,
          initialPlaybackRate: state.playbackRate,
          initialPlaybackRateOccurredAt: playbackRateOccurredAt,
          completed: state.completed,
          initialCompletedOccurredAt: completedOccurredAt,
        },
      });
    }),
  );
}

async function replaceTags(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
  pending: Set<string>,
): Promise<void> {
  const store = transaction.objectStore("tags");
  const existing = await store.getAllKeys(mirrorPrefixRange(userId));
  const surviving = new Set(batch.tags.map((tag) => mirrorKey(userId, tag.id)));
  await Promise.all([
    ...existing
      .filter((key) => !surviving.has(key) && !pending.has(mirrorKeyTail(key)))
      .map((key) => store.delete(key)),
    ...batch.tags
      .filter((tag) => !pending.has(tag.id))
      .map((tag) => {
        const record: MirrorTag = {
          key: mirrorKey(userId, tag.id),
          userId,
          tagId: tag.id,
          name: tag.name,
        };
        return store.put(record);
      }),
  ]);
}

async function replaceCollections(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
  pending: Set<string>,
): Promise<void> {
  const store = transaction.objectStore("collections");
  const edges = transaction.objectStore("collectionBooks");
  const existing = await store.getAllKeys(mirrorPrefixRange(userId));
  const surviving = new Set(
    batch.collections.map((collection) => mirrorKey(userId, collection.id)),
  );
  const dropped = existing.filter((key) => !surviving.has(key) && !pending.has(mirrorKeyTail(key)));

  await Promise.all([
    ...dropped.flatMap((key) => [
      store.delete(key),
      edges.delete(mirrorPrefixRange(userId, mirrorKeyTail(key))),
    ]),
    ...batch.collections.map((collection) =>
      edges.delete(mirrorPrefixRange(userId, collection.id)),
    ),
  ]);

  await Promise.all(
    batch.collections.flatMap((collection) => {
      const record: MirrorCollection = {
        key: mirrorKey(userId, collection.id),
        userId,
        collectionId: collection.id,
        name: collection.name,
        updatedAt: collection.updatedAt,
      };
      const members: MirrorCollectionBook[] = collection.books.map((member) => ({
        key: mirrorKey(userId, collection.id, member.bookId),
        userId,
        collectionId: collection.id,
        bookId: member.bookId,
        position: member.position,
      }));
      return [store.put(record), ...members.map((member) => edges.put(member))];
    }),
  );
}

async function writePreferences(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
): Promise<void> {
  if (!batch.preferences) return;
  await transaction.objectStore("preferences").put({ userId, ...batch.preferences });
}

async function writeListeningSessions(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
): Promise<void> {
  const store = transaction.objectStore("listeningSessions");
  await Promise.all(
    batch.listeningSessions.map((session) => {
      const record: MirrorListeningSession = {
        key: mirrorKey(userId, session.id),
        userId,
        sessionId: session.id,
        bookId: session.bookId,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        startPositionMs: session.startPositionMs,
        endPositionMs: session.endPositionMs,
        listenedMs: session.listenedMs,
      };
      return store.put(record);
    }),
  );
}

async function applyTombstones(
  transaction: MirrorTransaction,
  userId: string,
  batch: PullBatch,
  digestedBookIds: readonly string[] | undefined,
  protectedBooks: Set<string>,
  imports: Set<string>,
): Promise<void> {
  const doomedSet = new Set((batch.tombstones || []).map((tombstone) => tombstone.bookId));
  const emptyKnownLocalSet =
    digestedBookIds?.length === 0 && !batch.tombstones?.length && !imports.size;
  const verifyLiveSet = !!(batch.complete && !batch.liveBookIds && digestedBookIds);
  if (!emptyKnownLocalSet && !doomedSet.size && !batch.liveBookIds && !verifyLiveSet) return;
  const localIds = emptyKnownLocalSet
    ? []
    : (await transaction.objectStore("books").getAllKeys(mirrorPrefixRange(userId))).map(
        mirrorKeyTail,
      );
  if (batch.complete && !batch.liveBookIds && digestedBookIds) {
    if (!sameIds(localIds, digestedBookIds)) throw new LiveBookSetChangedError();
  }
  if (batch.liveBookIds) {
    const live = new Set(batch.liveBookIds);
    for (const bookId of localIds)
      if (!live.has(bookId) && !imports.has(bookId)) doomedSet.add(bookId);
  }
  const localIdSet = new Set(localIds);
  const doomed = [...doomedSet].filter(
    (bookId) => localIdSet.has(bookId) && !protectedBooks.has(bookId),
  );
  if (!doomed.length) return;

  const doomedIds = new Set(doomed);
  const books = transaction.objectStore("books");
  const chapters = transaction.objectStore("chapters");
  const bookChapters = transaction.objectStore("bookChapters");
  const bookTags = transaction.objectStore("bookTags");
  const playbackStates = transaction.objectStore("playbackStates");
  const collectionBooks = transaction.objectStore("collectionBooks");
  const listeningSessions = transaction.objectStore("listeningSessions");

  const [edgeKeys, sessionKeyGroups] = await Promise.all([
    collectionBooks.getAllKeys(mirrorPrefixRange(userId)),
    Promise.all(
      doomed.map((bookId) => listeningSessions.index("by-user-book").getAllKeys([userId, bookId])),
    ),
  ]);

  await Promise.all([
    ...doomed.flatMap((bookId) => [
      books.delete(mirrorKey(userId, bookId)),
      playbackStates.delete(mirrorKey(userId, bookId)),
      chapters.delete(mirrorPrefixRange(userId, bookId)),
      bookChapters.delete(mirrorKey(userId, bookId)),
      bookTags.delete(mirrorPrefixRange(userId, bookId)),
    ]),
    ...edgeKeys
      .filter((key) => doomedIds.has(mirrorKeyTail(key)))
      .map((key) => collectionBooks.delete(key)),
    ...sessionKeyGroups.flat().map((key) => listeningSessions.delete(key)),
  ]);
}

export async function purgeUser(userId: string): Promise<void> {
  const db = await database();
  const transaction = db.transaction(MIRROR_STORES, "readwrite");

  const books = transaction.objectStore("books");
  const chapters = transaction.objectStore("chapters");
  const bookChapters = transaction.objectStore("bookChapters");
  const playbackStates = transaction.objectStore("playbackStates");
  const tags = transaction.objectStore("tags");
  const bookTags = transaction.objectStore("bookTags");
  const collections = transaction.objectStore("collections");
  const collectionBooks = transaction.objectStore("collectionBooks");
  const listeningSessions = transaction.objectStore("listeningSessions");
  const userRange = IDBKeyRange.bound([userId], [userId, "￿"]);

  const [
    bookKeys,
    chapterKeys,
    bundleKeys,
    stateKeys,
    tagKeys,
    edgeKeys,
    collectionKeys,
    memberKeys,
    sessionKeys,
  ] = await Promise.all([
    books.getAllKeys(mirrorPrefixRange(userId)),
    chapters.index("by-user-book").getAllKeys(userRange),
    bookChapters.getAllKeys(mirrorPrefixRange(userId)),
    playbackStates.getAllKeys(mirrorPrefixRange(userId)),
    tags.getAllKeys(mirrorPrefixRange(userId)),
    bookTags.getAllKeys(mirrorPrefixRange(userId)),
    collections.getAllKeys(mirrorPrefixRange(userId)),
    collectionBooks.getAllKeys(mirrorPrefixRange(userId)),
    listeningSessions.index("by-user-book").getAllKeys(userRange),
  ]);

  await Promise.all([
    ...bookKeys.map((key) => books.delete(key)),
    ...chapterKeys.map((key) => chapters.delete(key)),
    ...bundleKeys.map((key) => bookChapters.delete(key)),
    ...stateKeys.map((key) => playbackStates.delete(key)),
    ...tagKeys.map((key) => tags.delete(key)),
    ...edgeKeys.map((key) => bookTags.delete(key)),
    ...collectionKeys.map((key) => collections.delete(key)),
    ...memberKeys.map((key) => collectionBooks.delete(key)),
    ...sessionKeys.map((key) => listeningSessions.delete(key)),
    transaction.objectStore("librarySnapshots").delete(userId),
    transaction.objectStore("preferences").delete(userId),
    transaction.objectStore("syncMeta").delete(userId),
  ]);

  await transaction.done;
}

export async function getSyncMeta(userId: string): Promise<MirrorSyncMeta | undefined> {
  const db = await database();
  return db.get("syncMeta", userId);
}

export async function healMirrorPlaybackFromLocal(userId: string): Promise<number> {
  assertAccountWritable(userId);
  await applyPendingProgressNormalizationsForUser(userId);
  const local = listLocalPlaybackStates(userId);
  if (!local.length) return 0;
  const db = await database();
  assertAccountWritable(userId);
  const transaction = db.transaction(["playbackStates", "downloads"], "readwrite");
  const states = transaction.objectStore("playbackStates");
  const downloads = transaction.objectStore("downloads");
  let healed = 0;

  try {
    for (const { bookId, state } of local) {
      const key = mirrorKey(userId, bookId);
      const [existing, download] = await Promise.all([states.get(key), downloads.get(key)]);
      const localRateClock = state.playbackRateOccurredAt ?? state.writtenAt ?? state.occurredAt;
      const localCompletedClock = state.completedOccurredAt ?? state.writtenAt ?? state.occurredAt;
      const existingRateClock = momentOf(
        existing?.playbackRateOccurredAt ?? existing?.stateOccurredAt ?? existing?.eventOccurredAt,
      );
      const existingCompletedClock = momentOf(
        existing?.completedOccurredAt ?? existing?.stateOccurredAt ?? existing?.eventOccurredAt,
      );
      const positionWins = state.occurredAt > momentOf(existing?.eventOccurredAt);
      const playbackRateWins =
        typeof state.playbackRate === "number" && localRateClock > existingRateClock;
      const completedWins =
        typeof state.completed === "boolean" && localCompletedClock > existingCompletedClock;
      if (!positionWins && !playbackRateWins && !completedWins) continue;

      const eventOccurredAt = positionWins
        ? new Date(state.occurredAt).toISOString()
        : (existing?.eventOccurredAt ?? new Date(state.occurredAt).toISOString());
      const playbackRateOccurredAt = playbackRateWins
        ? new Date(localRateClock).toISOString()
        : (existing?.playbackRateOccurredAt ?? existing?.stateOccurredAt ?? eventOccurredAt);
      const completedOccurredAt = completedWins
        ? new Date(localCompletedClock).toISOString()
        : (existing?.completedOccurredAt ?? existing?.stateOccurredAt ?? eventOccurredAt);
      const record: MirrorPlaybackState = {
        key,
        userId,
        bookId,
        positionMs: positionWins ? state.positionMs : (existing?.positionMs ?? state.positionMs),
        playbackRate: playbackRateWins
          ? (state.playbackRate ?? existing?.playbackRate ?? 1)
          : (existing?.playbackRate ?? state.playbackRate ?? 1),
        completed: completedWins
          ? (state.completed ?? existing?.completed ?? false)
          : (existing?.completed ?? state.completed ?? false),
        deviceId: existing?.deviceId ?? "",
        deviceSequence: existing?.deviceSequence ?? 0,
        eventOccurredAt,
        playbackRateOccurredAt,
        completedOccurredAt,
        stateOccurredAt: laterClock(playbackRateOccurredAt, completedOccurredAt),
        updatedAt: new Date(
          Math.max(
            Date.parse(eventOccurredAt),
            Date.parse(playbackRateOccurredAt),
            Date.parse(completedOccurredAt),
          ),
        ).toISOString(),
      };
      await states.put(record);
      if (download) {
        await downloads.put({
          ...download,
          book: {
            ...download.book,
            ...(positionWins
              ? {
                  initialPositionMs: record.positionMs,
                  initialProgressOccurredAt: eventOccurredAt,
                }
              : {}),
            ...(playbackRateWins ? { initialPlaybackRate: record.playbackRate } : {}),
            ...(playbackRateWins ? { initialPlaybackRateOccurredAt: playbackRateOccurredAt } : {}),
            ...(completedWins
              ? {
                  completed: record.completed,
                  initialCompletedOccurredAt: completedOccurredAt,
                }
              : {}),
          },
        });
      }
      healed += 1;
    }
    assertAccountWritable(userId);
    await transaction.done;
    if (healed > 0) notifyLibraryChanged();
    return healed;
  } catch (error) {
    abortQuietly(transaction);
    throw error;
  }
}

function momentOf(isoTimestamp: string | null | undefined): number {
  if (!isoTimestamp) return 0;
  const parsed = Date.parse(isoTimestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

function laterClock(left: string, right: string): string {
  return Date.parse(left) >= Date.parse(right) ? left : right;
}

export async function localLiveBooks(userId: string): Promise<{ ids: string[]; digest: string }> {
  const db = await database();
  const ids = (await db.getAllKeys("books", mirrorPrefixRange(userId))).map(mirrorKeyTail);
  return { ids, digest: await liveBookDigest(ids) };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((id) => rightSet.has(id));
}

export async function readMirrorLibrary(userId: string): Promise<{
  books: LibraryBook[];
  tags: string[];
  continueBook: LibraryBook | null;
}> {
  const db = await database();
  const revision = librarySnapshotRevision();
  if (revision !== null) {
    const lookup = db.transaction(["librarySnapshots", "syncMeta"], "readonly");
    const [cached, meta] = await Promise.all([
      lookup.objectStore("librarySnapshots").get(userId),
      lookup.objectStore("syncMeta").get(userId),
      lookup.done,
    ]);
    if (
      cached?.version === LIBRARY_SNAPSHOT_VERSION &&
      cached.revision === revision &&
      cached.cursor === (meta?.cursor ?? null)
    )
      return { books: cached.books, tags: cached.tags, continueBook: cached.continueBook };
  }
  const transaction = db.transaction(
    ["books", "playbackStates", "bookTags", "tags", "syncMeta"],
    "readonly",
  );
  const [books, states, edges, tags, meta] = await Promise.all([
    transaction.objectStore("books").getAll(mirrorPrefixRange(userId)),
    transaction.objectStore("playbackStates").getAll(mirrorPrefixRange(userId)),
    transaction.objectStore("bookTags").getAll(mirrorPrefixRange(userId)),
    transaction.objectStore("tags").getAll(mirrorPrefixRange(userId)),
    transaction.objectStore("syncMeta").get(userId),
    transaction.done,
  ]);

  const nameByTagId = new Map(tags.map((tag) => [tag.tagId, tag.name]));
  const tagsByBook = new Map<string, string[]>();
  for (const edge of edges) {
    const name = nameByTagId.get(edge.tagId);
    if (!name) continue;
    const names = tagsByBook.get(edge.bookId);
    if (names) names.push(name);
    else tagsByBook.set(edge.bookId, [name]);
  }
  for (const names of tagsByBook.values()) names.sort(byName);

  const statesByBook = new Map(states.map((state) => [state.bookId, state]));
  const rows = books.map((book) =>
    toLibraryBook(book, statesByBook.get(book.bookId), tagsByBook.get(book.bookId) ?? []),
  );
  const value = {
    books: rows,
    tags: tags.map((tag) => tag.name).sort(byName),
    continueBook: selectContinueBook(rows),
  };
  if (revision !== null) {
    try {
      await db.put("librarySnapshots", {
        key: userId,
        userId,
        revision,
        version: LIBRARY_SNAPSHOT_VERSION,
        cursor: meta?.cursor ?? null,
        ...value,
      });
    } catch {}
  }
  return value;
}

export async function persistPulledLibrarySnapshot(
  userId: string,
  revision: number,
  cursor: string,
  books: readonly PulledBook[],
  states: readonly PulledPlaybackState[],
  tags: readonly PulledTag[],
): Promise<void> {
  const stateByBook = new Map(states.map((state) => [state.bookId, state]));
  const nameByTagId = new Map(tags.map((tag) => [tag.id, tag.name]));
  const rows: LibraryBook[] = books.map((book) => {
    const names = book.tagIds
      .map((tagId) => nameByTagId.get(tagId))
      .filter((name): name is string => !!name);
    names.sort(byName);
    const state = stateByBook.get(book.id);
    return {
      id: book.id,
      title: book.title,
      author: book.author,
      narrator: book.narrator,
      series: book.series,
      chapterDiagnostic: book.chapterDiagnostic,
      archivedAt: book.archivedAt,
      createdAt: book.createdAt,
      updatedAt: book.updatedAt,
      tags: names,
      durationMs: book.media?.durationMs ?? null,
      positionMs: state?.positionMs ?? null,
      completed: state?.completed ?? null,
      progressUpdatedAt: state?.updatedAt ?? null,
    };
  });
  const db = await database();
  await db.put("librarySnapshots", {
    key: userId,
    userId,
    revision,
    version: LIBRARY_SNAPSHOT_VERSION,
    cursor,
    books: rows,
    tags: tags.map((tag) => tag.name).sort(byName),
    continueBook: selectContinueBook(rows),
  });
}

function byName(left: string, right: string): number {
  return left.localeCompare(right);
}

function toLibraryBook(
  book: MirrorBook,
  state: MirrorPlaybackState | undefined,
  tags: string[],
): LibraryBook {
  return {
    id: book.bookId,
    title: book.title,
    author: book.author,
    narrator: book.narrator,
    series: book.series,
    chapterDiagnostic: book.chapterDiagnostic,
    archivedAt: book.archivedAt,
    createdAt: book.createdAt,
    updatedAt: book.updatedAt,
    tags,
    durationMs: book.media?.durationMs ?? null,
    positionMs: state?.positionMs ?? null,
    completed: state?.completed ?? null,
    progressUpdatedAt: state?.updatedAt ?? null,
  };
}

export async function getMirrorPlayerBook(
  userId: string,
  bookId: string,
): Promise<MirrorPlayerBook | null> {
  await applyPendingProgressNormalizations(userId, bookId);
  const db = await database();
  const transaction = db.transaction(
    ["books", "bookChapters", "chapters", "playbackStates"],
    "readonly",
  );
  const key = mirrorKey(userId, bookId);
  const [book, bundle, legacyChapters, state] = await Promise.all([
    transaction.objectStore("books").get(key),
    transaction.objectStore("bookChapters").get(key),
    transaction.objectStore("chapters").index("by-user-book").getAll([userId, bookId]),
    transaction.objectStore("playbackStates").get(key),
    transaction.done,
  ]);
  if (!book?.media?.durationMs) return null;
  const fingerprintKind = book.media.fingerprintKind;
  const needsChapters =
    book.chaptersLoaded !== true &&
    bundle?.chaptersLoaded !== true &&
    !bundle?.chapters.length &&
    legacyChapters.length === 0;
  const chapters: MirrorBookChapters["chapters"] = needsChapters
    ? ((await hydrateMirrorBookChapters(userId, bookId)) ?? [])
    : (bundle?.chapters ?? legacyChapters);
  return {
    playerBook: {
      id: book.bookId,
      title: book.title,
      author: book.author,
      durationMs: book.media.durationMs,
      mediaUrl: "",
      coverUrl: null,
      chapters: chapters.map((chapter) => ({
        id: `${book.bookId}:${chapter.position}`,
        position: chapter.position,
        title: chapter.title,
        startMs: chapter.startMs,
        endMs: chapter.endMs,
      })),
      initialPositionMs: state?.positionMs ?? 0,
      initialProgressOccurredAt: state?.eventOccurredAt ?? null,
      initialPlaybackRate: state?.playbackRate ?? 1,
      initialPlaybackRateOccurredAt:
        state?.playbackRateOccurredAt ?? state?.stateOccurredAt ?? state?.eventOccurredAt ?? null,
      completed: state?.completed ?? false,
      initialCompletedOccurredAt:
        state?.completedOccurredAt ?? state?.stateOccurredAt ?? state?.eventOccurredAt ?? null,
    },
    mediaFingerprint: book.media.fingerprint,
    mediaFingerprintKind:
      fingerprintKind === "sample-v1" || fingerprintKind === "sha256-v1" ? fingerprintKind : null,
    mediaRenditionKey: book.media.renditionKey || "source-v1",
    byteSize: book.media.byteSize,
    sourceFilename: book.media.originalFilename,
    sourceMimeType: book.media.mimeType,
  };
}

export async function hydrateMirrorBookChapters(
  userId: string,
  bookId: string,
): Promise<MirrorBookChapters["chapters"] | null> {
  if (typeof fetch !== "function") return null;
  try {
    assertAccountWritable(userId);
    const response = await fetch(`/api/books/${encodeURIComponent(bookId)}/chapters`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (!response.ok) return null;
    const chapters = chaptersFromPayload(await response.json());
    if (!chapters) return null;
    assertAccountWritable(userId);
    const db = await database();
    await db.put("bookChapters", {
      key: mirrorKey(userId, bookId),
      userId,
      bookId,
      chaptersLoaded: true,
      chapters,
    });
    return chapters;
  } catch {
    return null;
  }
}

function chaptersFromPayload(body: unknown): MirrorBookChapters["chapters"] | null {
  if (!body || typeof body !== "object" || !("chapters" in body)) return null;
  const rows = (body as { chapters: unknown }).chapters;
  if (!Array.isArray(rows)) return null;
  const parsed: MirrorBookChapters["chapters"] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") return null;
    const { position, title, startMs, endMs } = row as Record<string, unknown>;
    if (
      typeof position !== "number" ||
      typeof title !== "string" ||
      typeof startMs !== "number" ||
      typeof endMs !== "number"
    )
      return null;
    parsed.push({ position, title, startMs, endMs });
  }
  return parsed;
}

export async function listMirrorCollections(
  userId: string,
  bookId: string,
): Promise<Array<{ id: string; name: string; includesBook: boolean }>> {
  const db = await database();
  const transaction = db.transaction(["collections", "collectionBooks"], "readonly");
  const [collections, members] = await Promise.all([
    transaction.objectStore("collections").getAll(mirrorPrefixRange(userId)),
    transaction.objectStore("collectionBooks").getAll(mirrorPrefixRange(userId)),
    transaction.done,
  ]);
  const includes = new Set(
    members.filter((member) => member.bookId === bookId).map((member) => member.collectionId),
  );
  return collections
    .map((collection) => ({
      id: collection.collectionId,
      name: collection.name,
      includesBook: includes.has(collection.collectionId),
    }))
    .sort((left, right) => byName(left.name, right.name));
}
