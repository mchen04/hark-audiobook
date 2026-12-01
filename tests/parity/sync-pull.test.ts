import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";

const database = await vi.hoisted(async () => {
  const { readFileSync } = await import("node:fs");
  const { parseEnvFile } = await import("../../scripts/lib/env-file.mjs");
  const { assertLocalDatabase } = await import("../../scripts/lib/assert-local-database.mjs");
  const environment = parseEnvFile(
    readFileSync(process.env.HARK_ENV_FILE ?? new URL("../../.env.test", import.meta.url), "utf8"),
  );
  assertLocalDatabase(environment.DATABASE_URL, { context: "Sync pull regression" });
  const { default: postgres } = await import("postgres");
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const schema = await import("@/server/db/schema");
  const client = postgres(environment.DATABASE_URL!, {
    max: 1,
    prepare: false,
    connection: { statement_timeout: 5000 },
  });
  return { client, db: drizzle(client, { schema }) };
});

vi.mock("server-only", () => ({}));
vi.mock("@/server/db/client", () => ({ db: database.db }));

import { books, playbackStates, user } from "@/server/db/schema";
import { loadPullBatch } from "@/server/sync/pull";

afterAll(() => database.client.end());

const at = (iso: string) => sql`${iso}::timestamptz`;

it("delivers progress saved after the cursor for books that did not change", async () => {
  const account = { id: randomUUID(), email: `${randomUUID()}@hark.test`, name: "Pull fixture" };
  const other = { id: randomUUID(), email: `${randomUUID()}@hark.test`, name: "Other fixture" };
  const [quiet, edited, foreign] = [randomUUID(), randomUUID(), randomUUID()];
  try {
    await database.db.insert(user).values([account, other]);
    await database.db.insert(books).values([
      { id: quiet, ownerId: account.id, title: "Quiet", updatedAt: at("2026-01-01T00:00:00Z") },
      { id: edited, ownerId: account.id, title: "Edited", updatedAt: at("2026-03-01T00:00:00Z") },
      { id: foreign, ownerId: other.id, title: "Foreign", updatedAt: at("2026-03-01T00:00:00Z") },
    ]);
    await database.db.insert(playbackStates).values(
      [
        [account.id, quiet, 4200],
        [other.id, foreign, 9900],
      ].map(([userId, bookId, positionMs]) => ({
        userId: userId as string,
        bookId: bookId as string,
        positionMs: positionMs as number,
        deviceId: "device-b",
        eventOccurredAt: new Date("2026-02-01T00:00:00Z"),
        updatedAt: at("2026-02-01T00:00:00Z"),
      })),
    );

    const batch = await loadPullBatch(account.id, "2026-01-15T00:00:00.000000Z");

    expect(batch.complete).toBe(true);
    expect(batch.books.map((book) => book.id)).toEqual([edited]);
    expect(batch.playbackStates.map((state) => [state.bookId, state.positionMs])).toEqual([
      [quiet, 4200],
    ]);
  } finally {
    await database.db.delete(user).where(inArray(user.id, [account.id, other.id]));
  }
}, 10000);
