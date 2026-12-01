import { z } from "zod";

import { compressJsonResponse, withQuery } from "@/server/api/route-handler";
import { loadPullBatch } from "@/server/sync/pull";

export const runtime = "nodejs";

const sinceSchema = z.iso.datetime();
const pageSizeSchema = z.coerce.number().int().min(1000).max(20000);

export const GET = withQuery(async ({ request, session }) => {
  const query = new URL(request.url).searchParams;
  const since = query.get("since");
  if (since !== null && !sinceSchema.safeParse(since).success) {
    return Response.json({ error: "Invalid sync cursor." }, { status: 400 });
  }
  const finalSnapshotsOnly = query.get("snapshots") === "final";
  const liveBookDigest = query.get("liveBooks");
  const withChapters = query.get("chapters") !== "0";
  const pageSizeRaw = query.get("pageSize");
  const pageSize = pageSizeRaw === null ? undefined : pageSizeSchema.safeParse(pageSizeRaw);
  if (pageSize && !pageSize.success) {
    return Response.json({ error: "Invalid page size." }, { status: 400 });
  }
  const options = {
    finalSnapshotsOnly,
    liveBookDigest,
    pageSize: pageSize?.data,
    withChapters,
  };
  return compressJsonResponse(
    request,
    Response.json(await loadPullBatch(session.user.id, since, options)),
  );
});
