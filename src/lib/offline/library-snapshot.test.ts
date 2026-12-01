import { beforeEach, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";

import { saveLocalPlaybackState } from "@/lib/playback-core";

import {
  applyPullBatch,
  healMirrorPlaybackFromLocal,
  persistPulledLibrarySnapshot,
  purgeUser,
  readMirrorLibrary,
} from "./mirror";
import { database } from "./db";
import * as mirrorDatabase from "./db";
import type { PullBatch, PulledBook } from "./sync-protocol";

const USER = "snapshot-user";
const REVISION_KEY = "chapterline:library-revision";

function book(id: string, title: string): PulledBook {
  return {
    id,
    title,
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

const storage = new Map<string, string>();

beforeEach(() => {
  vi.restoreAllMocks();
  storage.clear();
  vi.stubGlobal("indexedDB", new FakeIDBFactory());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
  });
});

it("serves a repeated read from the snapshot until the library revision moves", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));

  const first = await readMirrorLibrary(USER);
  const real = await database();
  const put = vi.spyOn(real, "put");
  vi.spyOn(mirrorDatabase, "database").mockResolvedValue(real);
  const cached = await readMirrorLibrary(USER);
  expect(put).not.toHaveBeenCalled();
  expect(cached.books.map((row) => row.title)).toEqual(["First title"]);
  expect(cached.tags).toEqual(first.tags);

  storage.set(REVISION_KEY, String(Number(storage.get(REVISION_KEY) ?? "0") + 1));
  const rebuilt = await readMirrorLibrary(USER);
  expect(put).toHaveBeenCalled();
  expect(rebuilt.books.map((row) => row.title)).toEqual(["First title"]);
  real.close();
});

it("drops the snapshot as soon as a pull changes the library", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));
  const first = await readMirrorLibrary(USER);

  await applyPullBatch(
    USER,
    batch({
      cursor: "2026-07-02T00:00:00.000Z",
      books: [book("book-1", "Updated title")],
    }),
  );
  const updated = await readMirrorLibrary(USER);
  expect(updated.books).not.toBe(first.books);
  expect(updated.books.map((row) => row.title)).toEqual(["Updated title"]);
});

it("ignores a snapshot written by another layout version", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));
  const first = await readMirrorLibrary(USER);
  const db = await database();
  await db.put("librarySnapshots", {
    key: USER,
    userId: USER,
    revision: Number(storage.get(REVISION_KEY) ?? "0"),
    version: 0,
    cursor: "2026-07-01T00:00:00.000Z",
    books: [],
    tags: [],
    continueBook: null,
  });

  const rebuilt = await readMirrorLibrary(USER);
  expect(rebuilt.books).not.toBe(first.books);
  expect(rebuilt.books.map((row) => row.title)).toEqual(["First title"]);
  expect((await db.get("librarySnapshots", USER))?.version).toBe(1);
  db.close();
});

it("purges the snapshot with the rest of the account", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));
  await readMirrorLibrary(USER);
  await purgeUser(USER);

  const db = await database();
  expect(await db.get("librarySnapshots", USER)).toBeUndefined();
  db.close();
});

it("refreshes the snapshot after local progress is healed into the mirror", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));
  const before = await readMirrorLibrary(USER);
  expect(before.books[0]?.positionMs).toBeNull();

  saveLocalPlaybackState(USER, "book-1", {
    positionMs: 5_000,
    playbackRate: 1,
    occurredAt: Date.now(),
  });
  expect(await healMirrorPlaybackFromLocal(USER)).toBe(1);

  const healed = await readMirrorLibrary(USER);
  expect(healed.books[0]?.positionMs).toBe(5_000);
  expect(healed.books).not.toBe(before.books);
});

it("serves the listing a completed first pull persisted without another scan", async () => {
  const pulled = book("book-1", "Pulled title");
  const state = {
    bookId: "book-1",
    positionMs: 4_000,
    playbackRate: 1,
    completed: false,
    deviceId: "device-1",
    deviceSequence: 1,
    eventOccurredAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
  const tags = [{ id: "tag-1", name: "Fiction" }];
  await applyPullBatch(USER, batch({ books: [{ ...pulled, tagIds: ["tag-1"] }], tags }));
  await persistPulledLibrarySnapshot(
    USER,
    Number(storage.get(REVISION_KEY) ?? "0"),
    "2026-07-01T00:00:00.000Z",
    [{ ...pulled, tagIds: ["tag-1"] }],
    [state],
    tags,
  );

  const real = await database();
  const put = vi.spyOn(real, "put");
  vi.spyOn(mirrorDatabase, "database").mockResolvedValue(real);
  const listing = await readMirrorLibrary(USER);
  expect(put).not.toHaveBeenCalled();
  expect(listing.books.map((row) => row.title)).toEqual(["Pulled title"]);
  expect(listing.books[0]?.tags).toEqual(["Fiction"]);
  expect(listing.books[0]?.positionMs).toBe(4_000);
  expect(listing.tags).toEqual(["Fiction"]);
  real.close();
});

it("rebuilds when a pull committed without announcing the change", async () => {
  await applyPullBatch(USER, batch({ books: [book("book-1", "First title")] }));
  await readMirrorLibrary(USER);
  const db = await database();
  const transaction = db.transaction(["books", "syncMeta"], "readwrite");
  const stored = await transaction.objectStore("books").get(`${USER}:book-1`);
  await transaction.objectStore("books").put({ ...stored!, title: "Committed title" });
  await transaction.objectStore("syncMeta").put({
    userId: USER,
    cursor: "2026-07-02T00:00:00.000Z",
    lastSyncedAt: "2026-07-02T00:00:00.000Z",
    replayAcknowledgements: 0,
  });
  await transaction.done;
  db.close();

  const listing = await readMirrorLibrary(USER);
  expect(listing.books.map((row) => row.title)).toEqual(["Committed title"]);
});
