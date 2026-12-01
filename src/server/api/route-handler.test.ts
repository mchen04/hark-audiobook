import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "fixture-user" } }) } },
}));
vi.mock("@/server/security/request-origin", () => ({ isTrustedMutationOrigin: () => true }));

import { SyncBusyError } from "@/server/db/sync-receipt";
import { compressJsonResponse, withMutation, withQuery } from "./route-handler";

it("turns only busy account admission into a retryable, credential-free response", async () => {
  const route = withMutation(async () => {
    throw new SyncBusyError();
  });
  const response = await route(new Request("http://localhost/api/books/local", { method: "POST" }));
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("1");
  expect(await response.json()).toEqual({ error: "Account sync is busy. Retry shortly." });
});

it("does not disguise unexpected errors as successful or busy writes", async () => {
  const fault = new Error("unrelated failure");
  const route = withMutation(async () => {
    throw fault;
  });
  await expect(
    route(new Request("http://localhost/api/books/local", { method: "POST" })),
  ).rejects.toBe(fault);
});

const largeBody = { value: "sync-payload".repeat(512), items: [1, 2, 3] };

function compressLarge(acceptEncoding: string) {
  return compressJsonResponse(
    new Request("http://localhost/api/sync/pull", {
      headers: { "accept-encoding": acceptEncoding },
    }),
    Response.json(largeBody),
  );
}

it("brotli-encodes large JSON responses when the client prefers it", async () => {
  const response = await compressLarge("br, gzip");
  expect(response.headers.get("content-encoding")).toBe("br");
  expect(response.headers.get("vary")).toContain("Accept-Encoding");
  const decoded = JSON.parse(
    brotliDecompressSync(Buffer.from(await response.arrayBuffer())).toString(),
  );
  expect(decoded).toEqual(largeBody);
});

it("falls back to gzip when the client refuses brotli", async () => {
  const response = await compressLarge("br;q=0, gzip");
  expect(response.headers.get("content-encoding")).toBe("gzip");
  const decoded = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString());
  expect(decoded).toEqual(largeBody);
});

it("serves plain JSON when the client accepts no supported encoding", async () => {
  const response = await compressLarge("identity");
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await response.json()).toEqual(largeBody);
});

it("does not spend compression work on small JSON responses", async () => {
  const response = await compressJsonResponse(
    new Request("http://localhost/api/sync/pull", { headers: { "accept-encoding": "gzip" } }),
    Response.json({ ok: true }),
  );
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await response.json()).toEqual({ ok: true });
});

it("leaves streamed query responses such as the account export unbuffered", async () => {
  const route = withQuery(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(largeBody)));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
  );
  const response = await route(
    new Request("http://localhost/api/account/export", { headers: { "accept-encoding": "gzip" } }),
  );
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(await response.json()).toEqual(largeBody);
});
