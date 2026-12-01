import type { BookTranscript } from "@/domain/transcript";
import { assertAccountWritable } from "@/lib/account-deletion-fence";

import { database, mirrorPrefixRange, type OfflineDb, type StoredChapterTranscript } from "./db";

function chapterKey(userId: string, bookId: string, chapterIndex: number) {
  return `${userId}:${bookId}:${String(chapterIndex).padStart(6, "0")}`;
}

function bookRange(userId: string, bookId: string) {
  const prefix = `${userId}:${bookId}:`;
  return IDBKeyRange.bound(prefix, `${prefix}￿`);
}

export async function storeBookTranscript(
  userId: string,
  bookId: string,
  transcript: BookTranscript,
): Promise<void> {
  assertAccountWritable(userId);
  const db = await database();
  const transaction = db.transaction("transcripts", "readwrite");
  let cursor = await transaction.store.openCursor(bookRange(userId, bookId));
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  for (const chapter of transcript.chapters) {
    await transaction.store.put({
      key: chapterKey(userId, bookId, chapter.index),
      userId,
      bookId,
      chapterIndex: chapter.index,
      granularity: chapter.granularity,
      sentences: chapter.sentences,
    });
  }
  assertAccountWritable(userId);
  await transaction.done;
}

export async function getTranscriptChapterIndexes(
  userId: string,
  bookId: string,
): Promise<number[]> {
  const db = await database();
  const records = await db.getAll("transcripts", bookRange(userId, bookId));
  return records.map((record) => record.chapterIndex);
}

export async function getChapterTranscript(
  userId: string,
  bookId: string,
  chapterIndex: number,
): Promise<StoredChapterTranscript | undefined> {
  const db = await database();
  return db.get("transcripts", chapterKey(userId, bookId, chapterIndex));
}

export async function deleteBookTranscript(
  db: OfflineDb,
  userId: string,
  bookId: string,
): Promise<void> {
  const keys = await db.getAllKeys("transcripts", bookRange(userId, bookId));
  if (!keys.length) return;
  const transaction = db.transaction("transcripts", "readwrite");
  await Promise.all([...keys.map((key) => transaction.store.delete(key)), transaction.done]);
}

export async function listBookIdsWithTranscripts(userId: string): Promise<Set<string>> {
  const db = await database();
  const keys = await db.getAllKeys("transcripts", mirrorPrefixRange(userId));
  const bookIds = new Set<string>();
  const prefix = `${userId}:`;
  for (const key of keys) {
    bookIds.add(key.slice(prefix.length, key.lastIndexOf(":")));
  }
  return bookIds;
}

export async function deleteAllTranscriptsForUser(userId: string): Promise<void> {
  const db = await database();
  const keys = await db.getAllKeys("transcripts", mirrorPrefixRange(userId));
  if (!keys.length) return;
  const transaction = db.transaction("transcripts", "readwrite");
  await Promise.all([...keys.map((key) => transaction.store.delete(key)), transaction.done]);
}
