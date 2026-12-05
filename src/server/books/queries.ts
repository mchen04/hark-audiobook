import { and, asc, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";

import { PLAYBACK_HISTORY_LIMIT } from "@/domain/playback-history";
import { db } from "@/server/db/client";
import {
  books,
  bookTags,
  chapters,
  collectionBooks,
  collections,
  listeningSessions,
  mediaAssets,
  playbackStates,
  playbackActions,
  tags,
} from "@/server/db/schema";
import { playbackHistoryLockKey } from "@/server/playback/lock-key";

import {
  decodeLibraryCursor,
  encodeLibraryCursor,
  libraryCursorValue,
  librarySortsAscending,
  type LibraryCursor,
  type LibrarySort,
} from "./library-cursor";

export type LibraryQuery = {
  query?: string;
  status?: "all" | "in-progress" | "not-started" | "finished" | "archived";
  tag?: string;
  sort?: LibrarySort;
  cursor?: string;
  limit?: number;
};

const librarySelection = {
  id: books.id,
  title: books.title,
  author: books.author,
  narrator: books.narrator,
  series: books.series,
  chapterDiagnostic: books.chapterDiagnostic,
  archivedAt: books.archivedAt,
  createdAt: books.createdAt,
  updatedAt: books.updatedAt,
  durationMs: mediaAssets.durationMs,
  positionMs: playbackStates.positionMs,
  completed: playbackStates.completed,
  progressUpdatedAt: playbackStates.updatedAt,
};

export async function listBooksPage(userId: string, input: LibraryQuery = {}) {
  const limit = Math.min(100, Math.max(1, input.limit || 50));
  const status = input.status || "all";
  const sort = input.sort || "activity";
  const conditions: SQL[] = [eq(books.ownerId, userId), statusCondition(status)];
  const normalizedQuery = input.query?.trim().toLowerCase();
  if (normalizedQuery) {
    const pattern = `%${normalizedQuery}%`;
    conditions.push(sql`${books.id} in (
      select ${books.id} from ${books}
      where ${books.ownerId} = ${userId}
        and lower(coalesce(${books.title}, '') || ' ' || coalesce(${books.author}, '') || ' ' || coalesce(${books.narrator}, '') || ' ' || coalesce(${books.series}, '')) like ${pattern}
      union
      select ${bookTags.bookId} from ${bookTags}
      join ${tags} on ${tags.id} = ${bookTags.tagId}
      where ${tags.userId} = ${userId} and lower(${tags.name}) like ${pattern}
    )`);
  }
  if (input.tag) {
    conditions.push(sql`exists (
      select 1 from ${bookTags}
      join ${tags} on ${tags.id} = ${bookTags.tagId}
      where ${bookTags.bookId} = ${books.id} and ${tags.name} = ${input.tag}
    )`);
  }
  const cursor = decodeLibraryCursor(input.cursor, sort);
  const sortExpression = librarySortExpression(sort);
  if (cursor) conditions.push(cursorCondition(sort, sortExpression, cursor));

  let activityFilter: SQL | null = null;
  if (sort === "activity" && !input.tag && !normalizedQuery) {
    const size = limit + 1;
    const [bookSide, stateSide] = await Promise.all([
      db
        .select({ id: books.id, value: books.updatedAt })
        .from(books)
        .leftJoin(
          playbackStates,
          and(eq(playbackStates.bookId, books.id), eq(playbackStates.userId, userId)),
        )
        .where(and(...conditions))
        .orderBy(desc(books.updatedAt), desc(books.id))
        .limit(size),
      db
        .select({ id: books.id, value: playbackStates.updatedAt })
        .from(playbackStates)
        .innerJoin(books, eq(books.id, playbackStates.bookId))
        .where(and(eq(playbackStates.userId, userId), ...conditions))
        .orderBy(desc(playbackStates.updatedAt), desc(books.id))
        .limit(size),
    ]);
    const valueById = new Map<string, Date>();
    for (const row of [...bookSide, ...stateSide]) {
      const current = valueById.get(row.id);
      if (!current || row.value.getTime() > current.getTime()) valueById.set(row.id, row.value);
    }
    const activityIds = [...valueById.entries()]
      .sort((left, right) => {
        const byValue = right[1].getTime() - left[1].getTime();
        if (byValue !== 0) return byValue;
        if (left[0] === right[0]) return 0;
        return left[0] < right[0] ? 1 : -1;
      })
      .slice(0, size)
      .map(([id]) => id);
    if (!activityIds.length) return { books: [], nextCursor: null, total: cursor ? null : 0 };
    activityFilter = inArray(books.id, activityIds);
  }

  const rows = await db
    .select(librarySelection)
    .from(books)
    .leftJoin(mediaAssets, eq(mediaAssets.bookId, books.id))
    .leftJoin(
      playbackStates,
      and(eq(playbackStates.bookId, books.id), eq(playbackStates.userId, userId)),
    )
    .where(and(...conditions, ...(activityFilter ? [activityFilter] : [])))
    .orderBy(
      librarySortsAscending(sort) ? asc(sortExpression) : desc(sortExpression),
      librarySortsAscending(sort) ? asc(books.id) : desc(books.id),
    )
    .limit(limit + 1);

  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeLibraryCursor({
          version: 1,
          sort,
          value: libraryCursorValue(sort, last),
          id: last.id,
        })
      : null;

  if (cursor) return { books: await withBookTags(pageRows), nextCursor, total: null };

  if (rows.length <= limit) {
    return { books: await withBookTags(pageRows), nextCursor: null, total: pageRows.length };
  }

  const [taggedBooks, [total]] = await Promise.all([
    withBookTags(pageRows),
    db
      .select({ value: count() })
      .from(books)
      .leftJoin(
        playbackStates,
        and(eq(playbackStates.bookId, books.id), eq(playbackStates.userId, userId)),
      )
      .where(and(...conditions)),
  ]);
  return { books: taggedBooks, nextCursor, total: total?.value || 0 };
}

export async function getLibraryOverview(userId: string) {
  const [[libraryTotal], tagRows, [continueBook]] = await Promise.all([
    db.select({ value: count() }).from(books).where(eq(books.ownerId, userId)),
    db
      .select({ name: tags.name })
      .from(tags)
      .where(eq(tags.userId, userId))
      .orderBy(asc(tags.name))
      .limit(100),
    db
      .select({
        ...librarySelection,
        tags: sql<string[]>`coalesce((
          select json_agg(${tags.name} order by ${tags.name})
          from ${bookTags}
          join ${tags} on ${tags.id} = ${bookTags.tagId}
          where ${bookTags.bookId} = ${books.id}
        ), '[]'::json)`,
      })
      .from(books)
      .leftJoin(mediaAssets, eq(mediaAssets.bookId, books.id))
      .leftJoin(
        playbackStates,
        and(eq(playbackStates.bookId, books.id), eq(playbackStates.userId, userId)),
      )
      .where(
        and(
          eq(books.ownerId, userId),
          sql`${books.archivedAt} is null`,
          sql`${playbackStates.completed} is not true`,
          sql`${playbackStates.positionMs} > 0`,
        ),
      )
      .orderBy(sql`${playbackStates.updatedAt} desc nulls last`, sql`${books.id} desc nulls last`)
      .limit(1),
  ]);

  return {
    libraryTotal: libraryTotal?.value || 0,
    tags: tagRows.map((tag) => tag.name),
    continueBook: continueBook || null,
  };
}

async function withBookTags<T extends { id: string }>(
  rows: T[],
): Promise<Array<T & { tags: string[] }>> {
  if (!rows.length) return [];
  const tagRows = await db
    .select({ bookId: bookTags.bookId, name: tags.name })
    .from(bookTags)
    .innerJoin(tags, eq(tags.id, bookTags.tagId))
    .where(
      inArray(
        bookTags.bookId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(tags.name));
  const byBook = new Map<string, string[]>();
  for (const tag of tagRows) {
    const names = byBook.get(tag.bookId) || [];
    names.push(tag.name);
    byBook.set(tag.bookId, names);
  }
  return rows.map((row) => ({ ...row, tags: byBook.get(row.id) || [] }));
}

function statusCondition(status: NonNullable<LibraryQuery["status"]>): SQL {
  if (status === "archived") return sql`${books.archivedAt} is not null`;
  if (status === "finished") {
    return sql`${books.archivedAt} is null and coalesce(${playbackStates.completed}, false) = true`;
  }
  if (status === "in-progress") {
    return sql`${books.archivedAt} is null and coalesce(${playbackStates.completed}, false) = false and coalesce(${playbackStates.positionMs}, 0) > 0`;
  }
  if (status === "not-started") {
    return sql`${books.archivedAt} is null and coalesce(${playbackStates.completed}, false) = false and coalesce(${playbackStates.positionMs}, 0) = 0`;
  }
  return sql`${books.archivedAt} is null`;
}

function librarySortExpression(sort: NonNullable<LibraryQuery["sort"]>): SQL {
  if (sort === "title") return sql`lower(${books.title})`;
  if (sort === "author") return sql`lower(${books.author})`;
  if (sort === "added") return sql`${books.createdAt}`;
  return sql`greatest(${books.updatedAt}, ${playbackStates.updatedAt})`;
}

function cursorCondition(
  sort: NonNullable<LibraryQuery["sort"]>,
  expression: SQL,
  cursor: LibraryCursor,
): SQL {
  if (librarySortsAscending(sort)) {
    return sql`(${expression}, ${books.id}) > (${cursor.value}, ${cursor.id}::uuid)`;
  }
  return sql`(${expression}, ${books.id}) < (${cursor.value}::timestamptz, ${cursor.id}::uuid)`;
}

export async function getBookForUser(userId: string, bookId: string) {
  const [book] = await db
    .select({
      id: books.id,
      title: books.title,
      author: books.author,
      narrator: books.narrator,
      description: books.description,
      series: books.series,
      seriesPosition: books.seriesPosition,
      archivedAt: books.archivedAt,
      chapterDiagnostic: books.chapterDiagnostic,
      originalFilename: mediaAssets.originalFilename,
      byteSize: mediaAssets.byteSize,
      durationMs: mediaAssets.durationMs,
      mimeType: mediaAssets.mimeType,
      mediaFingerprint: mediaAssets.fingerprint,
      mediaFingerprintKind: mediaAssets.fingerprintKind,
      mediaRenditionKey: mediaAssets.renditionKey,
      positionMs: playbackStates.positionMs,
      playbackRate: playbackStates.playbackRate,
      completed: playbackStates.completed,
      progressUpdatedAt: playbackStates.updatedAt,
      progressOccurredAt: playbackStates.eventOccurredAt,
      playbackRateOccurredAt: playbackStates.playbackRateOccurredAt,
      completedOccurredAt: playbackStates.completedOccurredAt,
      stateOccurredAt: playbackStates.stateOccurredAt,
      tags: sql<string[]>`coalesce((
        select json_agg(${tags.name} order by ${tags.name})
        from ${bookTags}
        join ${tags} on ${tags.id} = ${bookTags.tagId}
        where ${bookTags.bookId} = ${books.id}
      ), '[]'::json)`,
    })
    .from(books)
    .leftJoin(mediaAssets, eq(mediaAssets.bookId, books.id))
    .leftJoin(
      playbackStates,
      and(eq(playbackStates.bookId, books.id), eq(playbackStates.userId, userId)),
    )
    .where(and(eq(books.id, bookId), eq(books.ownerId, userId)))
    .limit(1);

  if (!book) return null;
  const chapterRows = await db
    .select()
    .from(chapters)
    .where(eq(chapters.bookId, bookId))
    .orderBy(chapters.position);

  return { ...book, chapters: chapterRows };
}

export async function getNextBookInCollection(userId: string, bookId: string) {
  const rows = await db.execute<{ id: string; title: string; collectionName: string }>(sql`
    with membership as (
      select ${collectionBooks.collectionId} as collection_id,
             ${collectionBooks.position} as position,
             ${collections.name} as collection_name
      from ${collectionBooks}
      join ${collections} on ${collections.id} = ${collectionBooks.collectionId}
      where ${collectionBooks.bookId} = ${bookId}::uuid
        and ${collections.userId} = ${userId}
      order by ${collectionBooks.position} asc
      limit 1
    )
    select ${books.id} as id,
           ${books.title} as title,
           membership.collection_name as "collectionName"
    from membership
    join ${collectionBooks} on ${collectionBooks.collectionId} = membership.collection_id
    join ${books} on ${books.id} = ${collectionBooks.bookId}
    left join ${playbackStates}
      on ${playbackStates.bookId} = ${books.id}
     and ${playbackStates.userId} = ${userId}
    where ${collectionBooks.position} > membership.position
      and ${books.ownerId} = ${userId}
      and ${books.archivedAt} is null
      and coalesce(${playbackStates.completed}, false) = false
    order by ${collectionBooks.position} asc
    limit 1
  `);
  return rows[0] || null;
}

export async function listRecentSessionsForBook(userId: string, bookId: string, limit = 5) {
  return db
    .select({
      id: listeningSessions.id,
      startedAt: listeningSessions.startedAt,
      endedAt: listeningSessions.endedAt,
      startPositionMs: listeningSessions.startPositionMs,
      endPositionMs: listeningSessions.endPositionMs,
      listenedMs: listeningSessions.listenedMs,
    })
    .from(listeningSessions)
    .where(and(eq(listeningSessions.userId, userId), eq(listeningSessions.bookId, bookId)))
    .orderBy(desc(listeningSessions.startedAt))
    .limit(limit);
}

export function expectRow<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("Expected a returned row.");
  return row;
}

export async function getOwnedBook(userId: string, bookId: string) {
  const [owned] = await db
    .select({
      id: books.id,
      durationMs: mediaAssets.durationMs,
    })
    .from(books)
    .leftJoin(mediaAssets, eq(mediaAssets.bookId, books.id))
    .where(and(eq(books.id, bookId), eq(books.ownerId, userId)))
    .limit(1);
  return owned || null;
}

export async function getPlaybackHistorySnapshotForBook(
  userId: string,
  bookId: string,
  limit = PLAYBACK_HISTORY_LIMIT,
) {
  return db.transaction(async (transaction) => {
    const [boundary] = await transaction.execute<{ capturedAt: string }>(
      sql`select pg_advisory_xact_lock(hashtextextended(${playbackHistoryLockKey(userId, bookId)}, 0)), clock_timestamp() as "capturedAt"`,
    );
    const rows = await transaction
      .select({
        id: playbackActions.id,
        action: playbackActions.action,
        positionMs: playbackActions.positionMs,
        previousPositionMs: playbackActions.previousPositionMs,
        playbackRate: playbackActions.playbackRate,
        description: playbackActions.description,
        occurredAt: playbackActions.occurredAt,
        recordedAt: playbackActions.recordedAt,
      })
      .from(playbackActions)
      .where(and(eq(playbackActions.userId, userId), eq(playbackActions.bookId, bookId)))
      .orderBy(desc(playbackActions.recordedAt), desc(playbackActions.id))
      .limit(Math.min(PLAYBACK_HISTORY_LIMIT, Math.max(1, limit)));
    return { rows, capturedAt: boundary!.capturedAt };
  });
}
