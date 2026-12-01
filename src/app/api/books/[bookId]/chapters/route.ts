import { asc, eq } from "drizzle-orm";
import { z } from "zod";

import { withQuery } from "@/server/api/route-handler";
import { getOwnedBook } from "@/server/books/queries";
import { db } from "@/server/db/client";
import { chapters } from "@/server/db/schema";

export const runtime = "nodejs";

const paramsSchema = z.object({ bookId: z.uuid() });

export const GET = withQuery({ params: paramsSchema }, async ({ session, params }) => {
  const book = await getOwnedBook(session.user.id, params.bookId);
  if (!book) return Response.json({ error: "Not found" }, { status: 404 });
  const rows = await db
    .select({
      position: chapters.position,
      title: chapters.title,
      startMs: chapters.startMs,
      endMs: chapters.endMs,
    })
    .from(chapters)
    .where(eq(chapters.bookId, params.bookId))
    .orderBy(asc(chapters.position));
  return Response.json({ chapters: rows });
});
