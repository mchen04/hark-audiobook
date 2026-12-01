import { filterLibraryBooks, type LibraryQuery } from "@/domain/library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { IDBFactory as FakeIDBFactory, IDBObjectStore } from "fake-indexeddb";

import { PENDING_ACCOUNT_DELETION_KEY } from "@/lib/app-keys";
import {
  commitAccountSignOutFence,
  installAccountSignOutFence,
  reopenAccountAfterSignIn,
} from "@/lib/account-deletion-fence";
import {
  listProgressNormalizations,
  persistProgressNormalization,
} from "@/lib/offline-sync/normalizations";
import { saveLocalPlaybackState } from "@/lib/playback-core";

import { database, mirrorChapterKey, mirrorKey } from "./db";
import * as mirrorDatabase from "./db";
import { librarySnapshotRevision, notifyLibraryChanged } from "./library-revision";
import {
  applyPullBatch,
  readMirrorLibrary,
  listMirrorCollections,
  getMirrorPlayerBook,
  getSyncMeta,
  healMirrorPlaybackFromLocal,
  LiveBookSetChangedError,
  localLiveBooks,
  purgeUser,
} from "./mirror";
import {
  commitMetadataEdit,
  commitArchiveChange,
  commitTagEdge,
  commitCollectionEdge,
  commitTagList,
} from "./outbox";
import { listQueuedMutations } from "@/lib/offline-sync";
import * as projectionLocks from "@/lib/offline-sync/locks";
import { liveBookDigest } from "./live-book-digest";
import type { PullBatch, PulledBook } from "./sync-protocol";

async function listMirrorBooks(userId: string, query: LibraryQuery = {}) {
  return filterLibraryBooks((await readMirrorLibrary(userId)).books, query);
}
async function getMirrorContinueBook(userId: string) {
  return (await readMirrorLibrary(userId)).continueBook;
}
async function listMirrorTagNames(userId: string) {
  return (await readMirrorLibrary(userId)).tags;
}

const USER_A = "user-a";
const USER_B = "user-b";

function book(id: string, overrides: Partial<PulledBook> = {}): PulledBook {
  return {
    id,
    title: `Title ${id}`,
    author: "Author",
    narrator: null,
    description: null,
    series: null,
    seriesPosition: null,
    chapterDiagnostic: null,
    archivedAt: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    media: {
      originalFilename: `${id}.mp3`,
      mimeType: "audio/mpeg",
      byteSize: 1_000_000,
      fingerprint: "f".repeat(64),
      fingerprintKind: "sha256-v1",
      durationMs: 3_600_000,
    },
    chapters: [{ position: 0, title: "Opening", startMs: 0, endMs: 3_600_000 }],
    tagIds: [],
    ...overrides,
  };
}

function batch(overrides: Partial<PullBatch> = {}): PullBatch {
  return {
    since: null,
    cursor: "2026-07-01T00:00:00.000Z",
    complete: true,
    books: [],
    playbackStates: [],
    tags: [],
    collections: [],
    preferences: null,
    listeningSessions: [],
    liveBookIds: null,
    ...overrides,
  };
}

function progress(bookId: string, positionMs: number, updatedAt: string, completed = false) {
  return {
    bookId,
    positionMs,
    playbackRate: 1,
    completed,
    deviceId: "device-1",
    deviceSequence: 1,
    eventOccurredAt: updatedAt,
    updatedAt,
  };
}

async function storeContents(store: string): Promise<unknown[]> {
  const db = await database();
  const rows = await db.getAll(store as "books");
  db.close();
  return rows;
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new FakeIDBFactory());
});

describe("applyPullBatch", () => {
  it("rejects a batch for an account behind the durable deletion fence", async () => {
    const values = new Map([
      [
        PENDING_ACCOUNT_DELETION_KEY,
        JSON.stringify({
          userId: USER_A,
          deleteToken: "token-with-enough-entropy-for-the-fence-123456",
          phase: "purged",
          createdAt: Date.now(),
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
    });

    await expect(applyPullBatch(USER_A, batch({ books: [book("private-book")] }))).rejects.toThrow(
      /deletion/i,
    );
    expect(await storeContents("books")).toStrictEqual([]);

    vi.unstubAllGlobals();
  });

  it("writes a whole batch across every affected store", async () => {
    await applyPullBatch(
      USER_A,
      batch({
        cursor: "2026-07-02T00:00:00.000Z",
        books: [book("book-1", { tagIds: ["tag-1"] })],
        playbackStates: [progress("book-1", 500, "2026-07-02T00:00:00.000Z")],
        tags: [{ id: "tag-1", name: "Fiction" }],
        collections: [
          {
            id: "coll-1",
            name: "Queue",
            updatedAt: "2026-07-01T00:00:00.000Z",
            books: [{ bookId: "book-1", position: 0 }],
          },
        ],
        preferences: {
          skipBackMs: 15_000,
          skipForwardMs: 30_000,
          smartRewind: true,
          autoplayNextInCollection: false,
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
        listeningSessions: [
          {
            id: "session-1",
            bookId: "book-1",
            startedAt: "2026-07-02T00:00:00.000Z",
            endedAt: "2026-07-02T00:10:00.000Z",
            startPositionMs: 0,
            endPositionMs: 500,
            listenedMs: 500,
          },
        ],
      }),
    );

    for (const store of [
      "books",
      "bookChapters",
      "playbackStates",
      "tags",
      "bookTags",
      "collections",
      "collectionBooks",
      "preferences",
      "listeningSessions",
    ]) {
      expect(await storeContents(store), `${store} written`).toHaveLength(1);
    }
    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-02T00:00:00.000Z");
  });

  it("refreshes a downloaded player's values and independent clocks from pull", async () => {
    const key = `${USER_A}:book-1`;
    const db = await database();
    await db.put("downloads", {
      key,
      userId: USER_A,
      book: {
        id: "book-1",
        title: "Downloaded",
        author: "Author",
        durationMs: 600_000,
        chapters: [],
        initialPositionMs: 5_000,
        initialProgressOccurredAt: "2026-07-02T00:01:00.000Z",
        initialPlaybackRate: 1,
        initialPlaybackRateOccurredAt: "2026-07-02T00:01:00.000Z",
        completed: false,
        initialCompletedOccurredAt: "2026-07-02T00:01:00.000Z",
      },
      offlineMediaUrl: "/offline-media/book-1",
      offlineCoverUrl: null,
      byteSize: 1_000,
      downloadedAt: "2026-07-02T00:00:00.000Z",
    });
    db.close();

    await applyPullBatch(
      USER_A,
      batch({
        playbackStates: [
          {
            ...progress("book-1", 60_000, "2026-07-02T00:05:00.000Z", true),
            playbackRate: 2,
            playbackRateOccurredAt: "2026-07-02T00:04:00.000Z",
            completedOccurredAt: "2026-07-02T00:05:00.000Z",
            stateOccurredAt: "2026-07-02T00:05:00.000Z",
          },
        ],
      }),
    );

    const refreshedDb = await database();
    await expect(refreshedDb.get("downloads", key)).resolves.toMatchObject({
      book: {
        initialPositionMs: 60_000,
        initialProgressOccurredAt: "2026-07-02T00:05:00.000Z",
        initialPlaybackRate: 2,
        initialPlaybackRateOccurredAt: "2026-07-02T00:04:00.000Z",
        completed: true,
        initialCompletedOccurredAt: "2026-07-02T00:05:00.000Z",
      },
    });
    refreshedDb.close();
  });

  it("applies nothing when a row late in the batch cannot be written", async () => {
    await applyPullBatch(USER_A, batch({ cursor: "2026-07-01T00:00:00.000Z" }));

    const poisoned = batch({
      cursor: "2026-07-09T00:00:00.000Z",
      books: [book("book-1")],
      tags: [{ id: "tag-1", name: "Fiction" }],
      listeningSessions: [
        {
          id: "session-1",
          bookId: "book-1",
          startedAt: "2026-07-02T00:00:00.000Z",
          endedAt: "2026-07-02T00:10:00.000Z",
          startPositionMs: 0,
          endPositionMs: 500,
          listenedMs: () => 0,
        } as unknown as PullBatch["listeningSessions"][number],
      ],
    });

    await expect(applyPullBatch(USER_A, poisoned)).rejects.toThrow();

    expect(await storeContents("books")).toStrictEqual([]);
    expect(await storeContents("chapters")).toStrictEqual([]);
    expect(await storeContents("bookChapters")).toStrictEqual([]);
    expect(await storeContents("tags")).toStrictEqual([]);
    expect(await storeContents("listeningSessions")).toStrictEqual([]);
  });

  it("leaves the cursor where it was when the batch fails, so the pull re-fetches", async () => {
    await applyPullBatch(USER_A, batch({ cursor: "2026-07-01T00:00:00.000Z" }));
    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-01T00:00:00.000Z");

    const poisoned = batch({
      cursor: "2026-07-09T00:00:00.000Z",
      books: [book("book-1", { title: undefined as unknown as string, media: null })],
      listeningSessions: [
        {
          id: "s",
          bookId: "b",
          startedAt: "",
          endedAt: "",
          startPositionMs: 0,
          endPositionMs: 0,
          listenedMs: Symbol("nope"),
        } as unknown as PullBatch["listeningSessions"][number],
      ],
    });
    await expect(applyPullBatch(USER_A, poisoned)).rejects.toThrow();

    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-01T00:00:00.000Z");
  });

  it("replaces a book aggregate wholesale so removed chapters and tag edges go away", async () => {
    await applyPullBatch(
      USER_A,
      batch({
        books: [
          book("book-1", {
            tagIds: ["tag-1", "tag-2"],
            chapters: [
              { position: 0, title: "One", startMs: 0, endMs: 100 },
              { position: 1, title: "Two", startMs: 100, endMs: 200 },
              { position: 2, title: "Three", startMs: 200, endMs: 300 },
            ],
          }),
        ],
        tags: [
          { id: "tag-1", name: "Fiction" },
          { id: "tag-2", name: "Classics" },
        ],
      }),
    );
    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(3);
    expect(await storeContents("bookTags")).toHaveLength(2);

    await applyPullBatch(
      USER_A,
      batch({
        books: [
          book("book-1", {
            tagIds: ["tag-1"],
            chapters: [{ position: 0, title: "One", startMs: 0, endMs: 100 }],
          }),
        ],
        tags: [{ id: "tag-1", name: "Fiction" }],
      }),
    );

    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(1);
    expect(await storeContents("bookTags")).toHaveLength(1);
    expect(await storeContents("tags")).toHaveLength(1);
  });

  it("drops cached chapters when a later pull says the book has none", async () => {
    const chapters = [{ position: 0, title: "One", startMs: 0, endMs: 100 }];
    await applyPullBatch(USER_A, batch({ books: [book("book-1", { chapters })] }));
    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(1);

    await applyPullBatch(
      USER_A,
      batch({ cursor: "2026-07-03T00:00:00.000Z", books: [book("book-1", { chapters: [] })] }),
    );

    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(0);
  });

  it("keeps cached chapters when a pull arrives without chapter data", async () => {
    const chapters = [{ position: 0, title: "One", startMs: 0, endMs: 100 }];
    await applyPullBatch(USER_A, batch({ books: [book("book-1", { chapters })] }));

    await applyPullBatch(
      USER_A,
      batch({ cursor: "2026-07-03T00:00:00.000Z", books: [book("book-1", { chapters: [] })] }),
      undefined,
      undefined,
      undefined,
      { chaptersLoaded: false },
    );

    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(1);
  });

  it("keeps another account's rows untouched", async () => {
    await applyPullBatch(USER_B, batch({ books: [book("book-b")] }));
    await applyPullBatch(USER_A, batch({ books: [book("book-a")] }));

    expect(await listMirrorBooks(USER_B)).toHaveLength(1);
    expect(await listMirrorBooks(USER_A)).toHaveLength(1);
  });

  it("reads chapter rows stored by a device that has not pulled since the layout change", async () => {
    const source = book("book-legacy");
    const db = await database();
    const transaction = db.transaction(["books", "chapters"], "readwrite");
    transaction.objectStore("books").put({
      key: mirrorKey(USER_A, source.id),
      userId: USER_A,
      bookId: source.id,
      title: source.title,
      author: source.author,
      narrator: source.narrator,
      description: source.description,
      series: source.series,
      seriesPosition: source.seriesPosition,
      chapterDiagnostic: source.chapterDiagnostic,
      archivedAt: source.archivedAt,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
      media: source.media ? { ...source.media, renditionKey: "source-v1" } : null,
      searchText: source.title.toLowerCase(),
    });
    transaction.objectStore("chapters").put({
      key: mirrorChapterKey(USER_A, source.id, 0),
      userId: USER_A,
      bookId: source.id,
      position: 0,
      title: "Legacy opening",
      startMs: 0,
      endMs: 100,
    });
    await transaction.done;
    db.close();

    expect((await getMirrorPlayerBook(USER_A, "book-legacy"))?.playerBook.chapters).toStrictEqual([
      { id: "book-legacy:0", position: 0, title: "Legacy opening", startMs: 0, endMs: 100 },
    ]);
  });
});

describe("tombstones", () => {
  const seeded = () =>
    batch({
      books: [book("book-1"), book("book-2")],
      playbackStates: [
        progress("book-1", 10, "2026-07-01T00:00:00.000Z"),
        progress("book-2", 20, "2026-07-01T00:00:00.000Z"),
      ],
      tags: [{ id: "tag-1", name: "Fiction" }],
      collections: [
        {
          id: "coll-1",
          name: "Queue",
          updatedAt: "2026-07-01T00:00:00.000Z",
          books: [
            { bookId: "book-1", position: 0 },
            { bookId: "book-2", position: 1 },
          ],
        },
      ],
      listeningSessions: [
        {
          id: "session-2",
          bookId: "book-2",
          startedAt: "2026-07-02T00:00:00.000Z",
          endedAt: "2026-07-02T00:10:00.000Z",
          startPositionMs: 0,
          endPositionMs: 20,
          listenedMs: 20,
        },
      ],
    });

  it("never treats absence from a page as a deletion", async () => {
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(
      USER_A,
      batch({ complete: false, books: [book("book-1")], liveBookIds: null }),
    );

    expect((await listMirrorBooks(USER_A)).map((row) => row.id).sort()).toStrictEqual([
      "book-1",
      "book-2",
    ]);
  });

  it("deletes a book and everything hanging off it when the manifest omits it", async () => {
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(USER_A, batch({ ...seeded(), books: [], liveBookIds: ["book-1"] }));

    expect((await listMirrorBooks(USER_A)).map((row) => row.id)).toStrictEqual(["book-1"]);
    expect(await storeContents("playbackStates")).toHaveLength(1);
    expect((await getMirrorPlayerBook(USER_A, "book-1"))?.playerBook.chapters).toHaveLength(1);
    expect(await storeContents("collectionBooks")).toHaveLength(1);
    expect(await storeContents("listeningSessions")).toStrictEqual([]);
  });

  it("deletes a tombstoned book and everything hanging off it on an incremental pull", async () => {
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(
      USER_A,
      batch({
        since: "2026-07-01T00:00:00.000000Z",
        tombstones: [{ bookId: "book-2", deletedAt: "2026-07-03T00:00:00.000000Z" }],
      }),
    );

    expect((await listMirrorBooks(USER_A)).map((row) => row.id)).toStrictEqual(["book-1"]);
    expect(await storeContents("listeningSessions")).toStrictEqual([]);
  });

  it("ignores a tombstone for a book this device never held", async () => {
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(
      USER_A,
      batch({
        since: "2026-07-01T00:00:00.000000Z",
        tombstones: [{ bookId: "book-elsewhere", deletedAt: "2026-07-03T00:00:00.000000Z" }],
      }),
    );

    expect(await listMirrorBooks(USER_A)).toHaveLength(2);
  });

  it("keeps snapshot stores untouched by an interim page's empty streams", async () => {
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(
      USER_A,
      batch({ complete: false, tags: [], collections: [], listeningSessions: [] }),
    );

    expect(await listMirrorTagNames(USER_A)).toStrictEqual(["Fiction"]);
    expect(await storeContents("collections")).toHaveLength(1);
    expect(await storeContents("listeningSessions")).toHaveLength(1);
  });

  it("does not delete another account's books through one account's manifest", async () => {
    await applyPullBatch(USER_B, batch({ books: [book("book-b")] }));
    await applyPullBatch(USER_A, seeded());

    await applyPullBatch(USER_A, batch({ liveBookIds: [] }));

    expect(await listMirrorBooks(USER_A)).toStrictEqual([]);
    expect(await listMirrorBooks(USER_B)).toHaveLength(1);
  });

  it("drops a tag removed from the full vocabulary pull", async () => {
    await applyPullBatch(
      USER_A,
      batch({
        books: [book("book-1", { tagIds: ["tag-1", "tag-2"] })],
        tags: [
          { id: "tag-1", name: "Fiction" },
          { id: "tag-2", name: "Classics" },
        ],
      }),
    );
    expect(await listMirrorTagNames(USER_A)).toStrictEqual(["Classics", "Fiction"]);

    await applyPullBatch(USER_A, batch({ tags: [{ id: "tag-1", name: "Fiction" }] }));

    expect(await listMirrorTagNames(USER_A)).toStrictEqual(["Fiction"]);
  });

  it("drops a collection and its membership removed from the full pull", async () => {
    await applyPullBatch(
      USER_A,
      batch({
        books: [book("book-1")],
        collections: [
          {
            id: "coll-1",
            name: "Queue",
            updatedAt: "2026-07-01T00:00:00.000Z",
            books: [{ bookId: "book-1", position: 0 }],
          },
        ],
      }),
    );

    await applyPullBatch(USER_A, batch({ collections: [] }));

    expect(await storeContents("collections")).toStrictEqual([]);
    expect(await storeContents("collectionBooks")).toStrictEqual([]);
  });
});

function stubPlaybackStorage(): Map<string, string> {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  });
  return values;
}

describe("healMirrorPlaybackFromLocal", () => {
  it.each(["entry", "database-open"])(
    "a heal fenced at %s cannot inherit permission from a later sign-in",
    async (boundary) => {
      stubPlaybackStorage();
      const db = await database();
      try {
        saveLocalPlaybackState(USER_A, "book-1", { positionMs: 42000, occurredAt: Date.now() });
        if (boundary === "entry") {
          commitAccountSignOutFence();
          const healing = healMirrorPlaybackFromLocal(USER_A).catch((error: unknown) => error);
          await reopenAccountAfterSignIn(USER_B);
          expect(await healing).toMatchObject({ message: expect.stringMatching(/sign.out/i) });
        } else {
          let opened!: (value: typeof db) => void;
          const open = vi.spyOn(mirrorDatabase, "database").mockReturnValueOnce(
            new Promise((resolve) => {
              opened = resolve;
            }),
          );
          const healing = healMirrorPlaybackFromLocal(USER_A).catch((error: unknown) => error);
          await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
          commitAccountSignOutFence();
          const get = IDBObjectStore.prototype.get;
          vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
            this: IDBObjectStore,
            key,
          ) {
            const request = get.call(this, key);
            if (this.name === "playbackStates") void reopenAccountAfterSignIn(USER_B);
            return request;
          });
          opened(db);
          expect(await healing).toMatchObject({ message: expect.stringMatching(/sign.out/i) });
        }
        expect(await db.getAll("playbackStates")).toEqual([]);
        expect(await db.getAll("downloads")).toEqual([]);
      } finally {
        db.close();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it.each(["deletion", "sign-out", "during-write", "normalization", "committed-sign-out"])(
    "refuses %s fences without partial writes and respects the fence's account scope",
    async (fence) => {
      const values = stubPlaybackStorage();
      const fenceAccount = () =>
        values.set(
          PENDING_ACCOUNT_DELETION_KEY,
          JSON.stringify({
            userId: USER_A,
            deleteToken: "disposable-fence-fixture",
            phase: "purged",
            createdAt: Date.now(),
          }),
        );
      try {
        for (const userId of [USER_A, USER_B]) {
          saveLocalPlaybackState(userId, "book-1", { positionMs: 42000, occurredAt: Date.now() });
        }
        if (fence === "normalization") {
          await persistProgressNormalization(USER_A, "book-1", {
            position: {
              submitted: { value: 42000, occurredAt: 1 },
              canonical: { value: 43000, occurredAt: 2 },
            },
          });
          fenceAccount();
        }
        const localBefore = new Map(values);
        if (fence === "deletion") fenceAccount();
        if (fence === "sign-out") installAccountSignOutFence(USER_A);
        if (fence === "committed-sign-out") commitAccountSignOutFence();
        if (fence === "during-write") {
          const put = IDBObjectStore.prototype.put;
          vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
            this: IDBObjectStore,
            value,
            key,
          ) {
            const request = put.call(this, value, key);
            if (this.name === "playbackStates" && value.userId === USER_A) fenceAccount();
            return request;
          });
        }
        await expect(healMirrorPlaybackFromLocal(USER_A)).rejects.toThrow(/deletion|sign.out/i);
        expect(await storeContents("playbackStates")).toEqual([]);
        expect(await storeContents("downloads")).toEqual([]);
        if (fence === "normalization") {
          expect(values).toEqual(localBefore);
          expect(await listProgressNormalizations(USER_A)).toHaveLength(1);
        }
        if (fence === "committed-sign-out") {
          await expect(healMirrorPlaybackFromLocal(USER_B)).rejects.toThrow(/sign.out/i);
          expect(await storeContents("playbackStates")).toEqual([]);
          return;
        }
        await expect(healMirrorPlaybackFromLocal(USER_B)).resolves.toBe(1);
        expect(await storeContents("playbackStates")).toMatchObject([
          { userId: USER_B, positionMs: 42000 },
        ]);
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    },
  );

  it("discovers register-only state when the joined snapshot write fails", async () => {
    const values = new Map<string, string>();
    const legacyKey = `chapterline:position:${USER_A}:book-1`;
    vi.stubGlobal("localStorage", {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === legacyKey) throw new DOMException("Quota exceeded", "QuotaExceededError");
        values.set(key, value);
      },
      removeItem: (key: string) => void values.delete(key),
    } as Storage);

    saveLocalPlaybackState(USER_A, "book-1", {
      positionMs: 75_000,
      occurredAt: Date.parse("2026-07-05T00:05:00.000Z"),
      playbackRate: 2,
      playbackRateOccurredAt: Date.parse("2026-07-05T00:06:00.000Z"),
      completed: false,
      completedOccurredAt: Date.parse("2026-07-05T00:04:00.000Z"),
      positionChanged: true,
      playbackRateChanged: true,
      completedChanged: true,
    });
    expect(values.has(legacyKey)).toBe(false);

    await expect(healMirrorPlaybackFromLocal(USER_A)).resolves.toBe(1);
    const healedDb = await database();
    await expect(healedDb.get("playbackStates", `${USER_A}:book-1`)).resolves.toMatchObject({
      positionMs: 75_000,
      eventOccurredAt: "2026-07-05T00:05:00.000Z",
      playbackRate: 2,
      playbackRateOccurredAt: "2026-07-05T00:06:00.000Z",
      completed: false,
      completedOccurredAt: "2026-07-05T00:04:00.000Z",
    });
    healedDb.close();
    vi.unstubAllGlobals();
  });

  it("projects a newer local rate without replacing newer position or completion fields", async () => {
    const key = `${USER_A}:book-1`;
    const db = await database();
    await db.put("playbackStates", {
      key,
      userId: USER_A,
      bookId: "book-1",
      positionMs: 600_000,
      playbackRate: 1,
      completed: true,
      deviceId: "device-2",
      deviceSequence: 4,
      eventOccurredAt: "2026-07-05T00:05:00.000Z",
      playbackRateOccurredAt: "2026-07-05T00:04:00.000Z",
      completedOccurredAt: "2026-07-05T00:05:00.000Z",
      stateOccurredAt: "2026-07-05T00:05:00.000Z",
      updatedAt: "2026-07-05T00:05:00.000Z",
    });
    await db.put("downloads", {
      key,
      userId: USER_A,
      book: {
        id: "book-1",
        title: "Downloaded",
        author: "Author",
        durationMs: 600_000,
        chapters: [],
        initialPositionMs: 600_000,
        initialProgressOccurredAt: "2026-07-05T00:05:00.000Z",
        initialPlaybackRate: 1,
        initialPlaybackRateOccurredAt: "2026-07-05T00:04:00.000Z",
        completed: true,
        initialCompletedOccurredAt: "2026-07-05T00:05:00.000Z",
      },
      offlineMediaUrl: "/offline-media/book-1",
      offlineCoverUrl: null,
      byteSize: 1_000,
      downloadedAt: "2026-07-05T00:00:00.000Z",
    });
    db.close();

    const values = new Map([
      [
        `chapterline:position:${USER_A}:book-1`,
        JSON.stringify({
          positionMs: 15_000,
          occurredAt: Date.parse("2026-07-05T00:01:00.000Z"),
          playbackRate: 2,
          playbackRateOccurredAt: Date.parse("2026-07-05T00:06:00.000Z"),
          completed: false,
          completedOccurredAt: Date.parse("2026-07-05T00:01:00.000Z"),
          writtenAt: Date.parse("2026-07-05T00:06:00.000Z"),
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (storageKey: string) => values.get(storageKey) ?? null,
    });

    try {
      await expect(healMirrorPlaybackFromLocal(USER_A)).resolves.toBe(1);
      const healedDb = await database();
      await expect(healedDb.get("playbackStates", key)).resolves.toMatchObject({
        positionMs: 600_000,
        playbackRate: 2,
        completed: true,
        eventOccurredAt: "2026-07-05T00:05:00.000Z",
        playbackRateOccurredAt: "2026-07-05T00:06:00.000Z",
        completedOccurredAt: "2026-07-05T00:05:00.000Z",
      });
      await expect(healedDb.get("downloads", key)).resolves.toMatchObject({
        book: {
          initialPositionMs: 600_000,
          initialProgressOccurredAt: "2026-07-05T00:05:00.000Z",
          initialPlaybackRate: 2,
          initialPlaybackRateOccurredAt: "2026-07-05T00:06:00.000Z",
          completed: true,
          initialCompletedOccurredAt: "2026-07-05T00:05:00.000Z",
        },
      });
      healedDb.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("purgeUser", () => {
  it("removes every row of one account from every mirror store and no other", async () => {
    const populated = (prefix: string) =>
      batch({
        books: [book(`${prefix}-book`, { tagIds: [`${prefix}-tag`] })],
        playbackStates: [progress(`${prefix}-book`, 10, "2026-07-01T00:00:00.000Z")],
        tags: [{ id: `${prefix}-tag`, name: `${prefix} tag` }],
        collections: [
          {
            id: `${prefix}-coll`,
            name: "Queue",
            updatedAt: "2026-07-01T00:00:00.000Z",
            books: [{ bookId: `${prefix}-book`, position: 0 }],
          },
        ],
        preferences: {
          skipBackMs: 15_000,
          skipForwardMs: 30_000,
          smartRewind: true,
          autoplayNextInCollection: false,
          updatedAt: "2026-07-01T00:00:00.000Z",
        },
        listeningSessions: [
          {
            id: `${prefix}-session`,
            bookId: `${prefix}-book`,
            startedAt: "2026-07-02T00:00:00.000Z",
            endedAt: "2026-07-02T00:10:00.000Z",
            startPositionMs: 0,
            endPositionMs: 10,
            listenedMs: 10,
          },
        ],
      });
    await applyPullBatch(USER_A, populated("a"));
    await applyPullBatch(USER_B, populated("b"));
    const legacy = await database();
    const legacyChapters = legacy.transaction("chapters", "readwrite");
    for (const [userId, bookId] of [
      [USER_A, "a-book"],
      [USER_B, "b-book"],
    ] as const) {
      legacyChapters.store.put({
        key: mirrorChapterKey(userId, bookId, 0),
        userId,
        bookId,
        position: 0,
        title: "Legacy",
        startMs: 0,
        endMs: 1,
      });
    }
    await legacyChapters.done;
    legacy.close();

    await purgeUser(USER_A);

    const stores = [
      "books",
      "chapters",
      "bookChapters",
      "playbackStates",
      "tags",
      "bookTags",
      "collections",
      "collectionBooks",
      "preferences",
      "listeningSessions",
      "syncMeta",
    ];
    const db = await database();
    for (const store of stores) {
      const rows = (await db.getAll(store as "books")) as { userId: string }[];
      expect(
        rows.map((row) => row.userId),
        `${store} after purge`,
      ).toStrictEqual([USER_B]);
    }
    db.close();
  });
});

describe("local library reads", () => {
  const library = () =>
    batch({
      books: [
        book("book-dune", {
          title: "Dune",
          author: "Frank Herbert",
          narrator: "Simon Vance",
          series: "Dune Chronicles",
          updatedAt: "2026-07-03T00:00:00.000Z",
          createdAt: "2026-01-03T00:00:00.000Z",
          tagIds: ["tag-scifi"],
        }),
        book("book-emma", {
          title: "Emma",
          author: "Jane Austen",
          updatedAt: "2026-07-01T00:00:00.000Z",
          createdAt: "2026-01-02T00:00:00.000Z",
          tagIds: ["tag-classics"],
        }),
        book("book-ilium", {
          title: "Ilium",
          author: "Dan Simmons",
          updatedAt: "2026-07-02T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
        book("book-attic", {
          title: "Attic Notes",
          author: "Anon",
          archivedAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
          createdAt: "2026-01-04T00:00:00.000Z",
        }),
      ],
      playbackStates: [
        progress("book-dune", 5_000, "2026-07-10T00:00:00.000Z"),
        progress("book-emma", 900, "2026-07-11T00:00:00.000Z"),
        progress("book-ilium", 0, "2026-07-09T00:00:00.000Z", true),
      ],
      tags: [
        { id: "tag-scifi", name: "Sci-Fi" },
        { id: "tag-classics", name: "Classics" },
      ],
    });

  beforeEach(async () => {
    await applyPullBatch(USER_A, library());
  });

  it("hides archived books from every non-archived status", async () => {
    expect((await listMirrorBooks(USER_A)).map((row) => row.id)).not.toContain("book-attic");
    expect(
      (await listMirrorBooks(USER_A, { status: "archived" })).map((row) => row.id),
    ).toStrictEqual(["book-attic"]);
  });

  it("splits in-progress, not-started and finished the way the server does", async () => {
    const ids = async (status: "in-progress" | "not-started" | "finished") =>
      (await listMirrorBooks(USER_A, { status })).map((row) => row.id).sort();
    expect(await ids("in-progress")).toStrictEqual(["book-dune", "book-emma"]);
    expect(await ids("finished")).toStrictEqual(["book-ilium"]);
    expect(await ids("not-started")).toStrictEqual([]);
  });

  it("searches title, author, narrator, series and tag names", async () => {
    const ids = async (query: string) =>
      (await listMirrorBooks(USER_A, { query })).map((row) => row.id);
    expect(await ids("herbert")).toStrictEqual(["book-dune"]);
    expect(await ids("simon vance")).toStrictEqual(["book-dune"]);
    expect(await ids("chronicles")).toStrictEqual(["book-dune"]);
    expect(await ids("classics")).toStrictEqual(["book-emma"]);
    expect(await ids("no such book")).toStrictEqual([]);
  });

  it("filters by an exact tag name", async () => {
    expect((await listMirrorBooks(USER_A, { tag: "Sci-Fi" })).map((row) => row.id)).toStrictEqual([
      "book-dune",
    ]);
    expect(await listMirrorBooks(USER_A, { tag: "Nonexistent" })).toStrictEqual([]);
  });

  it("sorts by title, author, added and activity", async () => {
    const ids = async (sort: "title" | "author" | "added" | "activity") =>
      (await listMirrorBooks(USER_A, { sort })).map((row) => row.id);
    expect(await ids("title")).toStrictEqual(["book-dune", "book-emma", "book-ilium"]);
    expect(await ids("author")).toStrictEqual(["book-ilium", "book-dune", "book-emma"]);
    expect(await ids("added")).toStrictEqual(["book-dune", "book-emma", "book-ilium"]);
    expect(await ids("activity")).toStrictEqual(["book-emma", "book-dune", "book-ilium"]);
  });

  it("attaches tag names and duration to each row", async () => {
    const [dune] = await listMirrorBooks(USER_A, { query: "dune" });
    expect(dune?.tags).toStrictEqual(["Sci-Fi"]);
    expect(dune?.durationMs).toBe(3_600_000);
    expect(dune?.positionMs).toBe(5_000);
  });

  it("builds a missing-media player route directly from the mirror", async () => {
    const route = await getMirrorPlayerBook(USER_A, "book-attic");

    expect(route).toMatchObject({
      mediaFingerprint: "f".repeat(64),
      mediaFingerprintKind: "sha256-v1",
      byteSize: 1_000_000,
      playerBook: {
        id: "book-attic",
        title: "Attic Notes",
        durationMs: 3_600_000,
        chapters: [{ position: 0, title: "Opening", startMs: 0, endMs: 3_600_000 }],
      },
    });
  });

  it("picks the most recently progressed unfinished book to continue", async () => {
    expect((await getMirrorContinueBook(USER_A))?.id).toBe("book-emma");
  });

  it("has nothing to continue when every book is finished, archived or untouched", async () => {
    await purgeUser(USER_A);
    await applyPullBatch(
      USER_A,
      batch({
        books: [book("book-1")],
        playbackStates: [progress("book-1", 0, "2026-07-01T00:00:00.000Z")],
      }),
    );
    expect(await getMirrorContinueBook(USER_A)).toBe(null);
  });
});

describe("scale", () => {
  it("lists, filters and sorts a thousand-book library from local data alone", async () => {
    const pad = (index: number) => String(index).padStart(4, "0");
    await applyPullBatch(
      USER_A,
      batch({
        books: Array.from({ length: 1_000 }, (_unused, index) =>
          book(`book-${pad(index)}`, {
            title: `Title ${pad(index)}`,
            author: `Author ${pad(index % 50)}`,
            updatedAt: `2026-07-01T00:00:${pad(index % 60).slice(2)}.000Z`,
            tagIds: index % 10 === 0 ? ["tag-1"] : [],
          }),
        ),
        tags: [{ id: "tag-1", name: "Fiction" }],
      }),
    );

    const started = performance.now();
    const all = await listMirrorBooks(USER_A, { sort: "title" });
    const tagged = await listMirrorBooks(USER_A, { tag: "Fiction" });
    const searched = await listMirrorBooks(USER_A, { query: "title 0777" });
    const elapsed = performance.now() - started;

    expect(all).toHaveLength(1_000);
    expect(all[0]?.id).toBe("book-0000");
    expect(tagged).toHaveLength(100);
    expect(searched.map((row) => row.id)).toStrictEqual(["book-0777"]);
    expect(elapsed).toBeLessThan(1_000);
  });
});

describe("localLiveBooks", () => {
  it("matches the server's digest of the same ids and changes with a local-only book", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1"), book("book-2")] }));
    await applyPullBatch(USER_B, batch({ books: [book("book-b")] }));
    const serverDigest = await liveBookDigest(["book-2", "book-1"]);

    expect((await localLiveBooks(USER_A)).digest).toBe(serverDigest);

    const db = await database();
    await db.put("books", {
      ...(await db.get("books", `${USER_A}:book-1`))!,
      key: `${USER_A}:orphan`,
      bookId: "orphan",
    });
    db.close();
    expect((await localLiveBooks(USER_A)).digest).not.toBe(serverDigest);
  });
});

describe("a batch that omitted the id list against the device's digest", () => {
  const idle = (cursor: string) =>
    batch({ cursor, tags: [{ id: "tag-9", name: "Changed" }], liveBookIds: null });

  async function addLocalOnlyBook(bookId: string) {
    const db = await database();
    const row = (await db.get("books", `${USER_A}:book-1`))!;
    await db.put("books", { ...row, key: `${USER_A}:${bookId}`, bookId });
    db.close();
  }

  it("applies while the device still holds exactly the digested ids", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1"), book("book-2")] }));
    const held = await localLiveBooks(USER_A);

    await applyPullBatch(USER_A, idle("2026-07-02T00:00:00.000Z"), held.ids);

    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-02T00:00:00.000Z");
    expect((await localLiveBooks(USER_A)).ids.sort()).toStrictEqual(["book-1", "book-2"]);
  });

  it("applies nothing when a book appeared after the digest was taken", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1")] }));
    const held = await localLiveBooks(USER_A);
    await addLocalOnlyBook("imported-meanwhile");

    await expect(
      applyPullBatch(USER_A, idle("2026-07-02T00:00:00.000Z"), held.ids),
    ).rejects.toBeInstanceOf(LiveBookSetChangedError);

    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-01T00:00:00.000Z");
    expect(await listMirrorTagNames(USER_A)).toStrictEqual([]);
    expect((await localLiveBooks(USER_A)).ids).toContain("imported-meanwhile");
  });

  it("applies nothing when one book was swapped for another of the same count", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1"), book("book-2")] }));
    const held = await localLiveBooks(USER_A);
    await addLocalOnlyBook("swapped-in");
    const db = await database();
    await db.delete("books", `${USER_A}:book-2`);
    db.close();

    await expect(
      applyPullBatch(USER_A, idle("2026-07-02T00:00:00.000Z"), held.ids),
    ).rejects.toBeInstanceOf(LiveBookSetChangedError);
  });

  it("applies nothing when a book disappeared after the digest was taken", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1"), book("book-2")] }));
    const held = await localLiveBooks(USER_A);
    const db = await database();
    await db.delete("books", `${USER_A}:book-2`);
    db.close();

    await expect(
      applyPullBatch(USER_A, idle("2026-07-02T00:00:00.000Z"), held.ids),
    ).rejects.toBeInstanceOf(LiveBookSetChangedError);
    expect((await getSyncMeta(USER_A))?.cursor).toBe("2026-07-01T00:00:00.000Z");
  });
});

it.each(["metadata", "archive", "tag", "collection"])(
  "keeps pending %s projections when a full pull replaces server state",
  async (kind) => {
    const owner = "queued-projection";
    const id = "pending-book";
    const original = book(id);
    const origin = { userId: owner, deviceId: "device" };
    await applyPullBatch(
      owner,
      batch({
        books: [original],
        tags: [{ id: "tag-one", name: "Favorite" }],
        collections: [
          { id: "collection-one", name: "Favorite", updatedAt: original.updatedAt, books: [] },
        ],
      }),
    );
    if (kind === "metadata") await commitMetadataEdit(origin, id, { title: "Queued title" });
    if (kind === "archive") await commitArchiveChange(origin, id, true);
    if (kind === "tag") await commitTagEdge(origin, id, "tag-one", true);
    if (kind === "collection") await commitCollectionEdge(origin, "collection-one", id, true);
    await applyPullBatch(
      owner,
      batch({
        cursor: "2026-07-02T00:00:00.000Z",
        books: [book(id, { title: "Remote title", media: null, chapters: [] })],
        liveBookIds: [id],
      }),
    );
    const current = (await readMirrorLibrary(owner)).books[0]!;
    if (kind === "metadata") expect(current.title).toBe("Queued title");
    if (kind === "archive") expect(current.archivedAt).not.toBeNull();
    if (kind === "tag") expect(current.tags).toEqual(["Favorite"]);
    if (kind === "collection")
      expect(await listMirrorCollections(owner, id)).toEqual([
        { id: "collection-one", name: "Favorite", includesBook: true },
      ]);
    expect(await listQueuedMutations(owner)).toHaveLength(1);
  },
);

it("creates a new tag name with its queued edge after an overlapping pull", async () => {
  await applyPullBatch(USER_A, batch({ books: [book("book-1")] }));
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const ready = new Promise<void>((done) => {
    entered = done;
  });
  const held = projectionLocks.withBookProjectionLock(USER_A, () => {
    entered();
    return gate;
  });
  await ready;
  const spy = vi.spyOn(projectionLocks, "withBookProjectionLock");
  try {
    const pull = applyPullBatch(
      USER_A,
      batch({ cursor: "2026-07-02T00:00:00.000Z", books: [book("book-1")] }),
    );
    const save = commitTagList({ userId: USER_A, deviceId: "device" }, "book-1", [], ["New tag"]);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([held, pull, save]);
    expect((await readMirrorLibrary(USER_A)).books[0]?.tags).toEqual(["New tag"]);
    expect((await listQueuedMutations(USER_A))[0]?.payload.name).toBe("New tag");
  } finally {
    release();
    spy.mockRestore();
  }
});

describe("chapter hydration", () => {
  it("fetches chapters once when the initial pull skipped them", async () => {
    await applyPullBatch(
      USER_A,
      batch({
        books: [
          book("book-1", {
            chapters: [],
            media: {
              originalFilename: "book-1.mp3",
              mimeType: "audio/mpeg",
              byteSize: 1_000_000,
              fingerprint: "f".repeat(64),
              fingerprintKind: "sha256-v1",
              durationMs: 3_600_000,
            },
          }),
        ],
      }),
      undefined,
      undefined,
      undefined,
      { chaptersLoaded: false },
    );
    await expect((await database()).getAllKeys("bookChapters")).resolves.toHaveLength(0);
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("/api/books/book-1/chapters");
      return Response.json({
        chapters: [
          { position: 0, title: "Hydrated one", startMs: 0, endMs: 100 },
          { position: 1, title: "Hydrated two", startMs: 100, endMs: 200 },
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = await getMirrorPlayerBook(USER_A, "book-1");
    expect(first?.playerBook.chapters.map((chapter) => chapter.title)).toEqual([
      "Hydrated one",
      "Hydrated two",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await getMirrorPlayerBook(USER_A, "book-1");
    expect(second?.playerBook.chapters).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("does not fetch when the pull already delivered chapters", async () => {
    await applyPullBatch(USER_A, batch({ books: [book("book-1")] }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const route = await getMirrorPlayerBook(USER_A, "book-1");
    expect(route?.playerBook.chapters).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("keeps an empty chapter list authoritative once hydration has run", async () => {
    await (
      await database()
    ).put("bookChapters", {
      key: mirrorKey(USER_A, "book-1"),
      userId: USER_A,
      bookId: "book-1",
      chaptersLoaded: true,
      chapters: [],
    });
    await applyPullBatch(USER_A, batch({ books: [book("book-1", { chapters: [] })] }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const route = await getMirrorPlayerBook(USER_A, "book-1");
    expect(route?.playerBook.chapters).toStrictEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("marks known-empty chapters on the book without writing a bundle", async () => {
    await applyPullBatch(
      USER_A,
      batch({ books: [book("book-1", { chapters: [] })] }),
      undefined,
      undefined,
      undefined,
      { chaptersLoaded: true },
    );
    const db = await database();
    await expect(db.getAllKeys("bookChapters")).resolves.toHaveLength(0);
    await expect(db.get("books", mirrorKey(USER_A, "book-1"))).resolves.toMatchObject({
      chaptersLoaded: true,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const route = await getMirrorPlayerBook(USER_A, "book-1");
    expect(route?.playerBook.chapters).toStrictEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
