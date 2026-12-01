import { createHash, randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, expect, it, vi } from "vitest";

const fixture = await vi.hoisted(async () => {
  const { readFileSync } = await import("node:fs");
  const { parseEnvFile } = await import("../../scripts/lib/env-file.mjs");
  const { assertLocalDatabase } = await import("../../scripts/lib/assert-local-database.mjs");
  const environment = parseEnvFile(
    readFileSync(process.env.HARK_ENV_FILE ?? new URL("../../.env.test", import.meta.url), "utf8"),
  );
  assertLocalDatabase(environment.DATABASE_URL, { context: "Book chapters route" });
  Object.assign(process.env, environment);
  const { randomUUID } = await import("node:crypto");
  const { default: postgres } = await import("postgres");
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const schema = await import("@/server/db/schema");
  const client = postgres(environment.DATABASE_URL!, {
    max: 1,
    connection: { statement_timeout: 5000 },
  });
  const owner = { id: randomUUID(), email: `${randomUUID()}@hark.test`, name: "Chapter owner" };
  const stranger = { id: randomUUID(), email: `${randomUUID()}@hark.test`, name: "Stranger" };
  return {
    client,
    db: drizzle(client, { schema }),
    owner,
    stranger,
    session: { user: owner },
    origin: environment.BETTER_AUTH_URL!,
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/server/db/client", () => ({ db: fixture.db }));
vi.mock("@/server/auth", () => ({
  auth: { api: { getSession: async () => fixture.session } },
}));

import { POST } from "@/app/api/books/local/route";
import { GET } from "@/app/api/books/[bookId]/chapters/route";
import { user } from "@/server/db/schema";

afterAll(() => fixture.client.end());

const chapters = [
  { position: 0, title: "One", startMs: 0, endMs: 30_000 },
  { position: 1, title: "Two", startMs: 30_000, endMs: 60_000 },
];

function readChapters(bookId: string) {
  return GET(new Request(`${fixture.origin}/api/books/${bookId}/chapters`), {
    params: Promise.resolve({ bookId }),
  });
}

it("returns a book's chapters to its owner and 404 to anyone else", async () => {
  const bookId = randomUUID();
  try {
    await fixture.db.insert(user).values([fixture.owner, fixture.stranger]);
    fixture.session = { user: fixture.owner };
    const registered = await POST(
      new Request(`${fixture.origin}/api/books/local`, {
        method: "POST",
        headers: { Origin: fixture.origin, "Content-Type": "application/json" },
        body: JSON.stringify({
          bookId,
          fileName: "chapters.mp3",
          mimeType: "audio/mpeg",
          byteSize: 1000,
          durationMs: 60_000,
          fingerprint: createHash("sha256").update(bookId).digest("hex"),
          fingerprintKind: "sha256-v1",
          renditionKey: "source-v1",
          title: "Chapter fixture",
          author: "Author",
          narrator: null,
          chapterDiagnostic: null,
          chapters,
        }),
      }),
    );
    expect(registered.status).toBe(201);

    const owned = await readChapters(bookId);
    expect(owned.status).toBe(200);
    expect(await owned.json()).toEqual({ chapters });

    fixture.session = { user: fixture.stranger };
    const foreign = await readChapters(bookId);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(await foreign.json())).not.toContain("One");

    expect((await readChapters(randomUUID())).status).toBe(404);
    expect((await readChapters("not-a-uuid")).status).toBe(404);
  } finally {
    fixture.session = { user: fixture.owner };
    await fixture.db.delete(user).where(inArray(user.id, [fixture.owner.id, fixture.stranger.id]));
  }
}, 10_000);
