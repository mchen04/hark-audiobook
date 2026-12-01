import "server-only";

import { brotliCompressSync, constants, gzipSync } from "node:zlib";

import { z } from "zod";

import { auth } from "@/server/auth";
import { SyncBusyError } from "@/server/db/sync-receipt";
import { isTrustedMutationOrigin } from "@/server/security/request-origin";

type RouteSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

type RouteArgs = { params: Promise<unknown> };

type QueryContext<P> = { request: Request; session: RouteSession; params: P };
type MutationContext<P, D> = QueryContext<P> & { data: D };

type RouteHandler = (request: Request, routeArgs?: RouteArgs) => Promise<Response>;

export function withQuery<P = Record<string, never>>(
  handler: (context: QueryContext<P>) => Promise<Response>,
): RouteHandler;
export function withQuery<PS extends z.ZodType>(
  options: { params: PS },
  handler: (context: QueryContext<z.infer<PS>>) => Promise<Response>,
): RouteHandler;
export function withQuery(
  first: { params: z.ZodType } | ((context: never) => Promise<Response>),
  second?: (context: never) => Promise<Response>,
): RouteHandler {
  const paramsSchema = typeof first === "function" ? undefined : first.params;
  const handler = (typeof first === "function" ? first : second!) as (
    context: QueryContext<unknown>,
  ) => Promise<Response>;
  return async (request, routeArgs) => {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const params = await resolveParams(paramsSchema, routeArgs);
    if (params.kind === "invalid") return Response.json({ error: "Not found" }, { status: 404 });
    return handler({ request, session, params: params.value });
  };
}

const MIN_COMPRESSED_BYTES = 1024;

export async function compressJsonResponse(
  request: Request,
  response: Response,
): Promise<Response> {
  const encoding = acceptedEncoding(request.headers.get("accept-encoding"));
  if (!encoding) return response;
  if (response.headers.has("content-encoding")) return response;
  if (!(response.headers.get("content-type") ?? "").startsWith("application/json")) return response;
  const bytes = Buffer.from(await response.clone().arrayBuffer());
  if (bytes.byteLength < MIN_COMPRESSED_BYTES) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Encoding", encoding);
  headers.set("Vary", appendVary(headers.get("Vary"), "Accept-Encoding"));
  headers.delete("Content-Length");
  const body =
    encoding === "br"
      ? brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : gzipSync(bytes);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function acceptedEncoding(header: string | null): "br" | "gzip" | null {
  if (!header) return null;
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [coding, ...parameters] = part.trim().toLowerCase().split(";");
    if (!coding) continue;
    const quality = parameters
      .map((parameter) => parameter.trim())
      .find((parameter) => parameter.startsWith("q="));
    const weight = quality ? Number(quality.slice(2)) : 1;
    weights.set(coding, Number.isFinite(weight) ? weight : 1);
  }
  const wildcard = weights.get("*") ?? 0;
  const weight = (coding: string) => weights.get(coding) ?? wildcard;
  if (weight("br") > 0 && weight("br") >= weight("gzip")) return "br";
  if (weight("gzip") > 0) return "gzip";
  return null;
}

function appendVary(current: string | null, value: string): string {
  if (!current) return value;
  return current
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .includes(value.toLowerCase())
    ? current
    : `${current}, ${value}`;
}

export function withMutation<P = Record<string, never>>(
  handler: (context: QueryContext<P>) => Promise<Response>,
): RouteHandler;
export function withMutation<PS extends z.ZodType, BS extends z.ZodType>(
  options: { params: PS; body: BS; invalidBody: string },
  handler: (context: MutationContext<z.infer<PS>, z.infer<BS>>) => Promise<Response>,
): RouteHandler;
export function withMutation<BS extends z.ZodType>(
  options: { body: BS; invalidBody: string },
  handler: (context: MutationContext<Record<string, never>, z.infer<BS>>) => Promise<Response>,
): RouteHandler;
export function withMutation<PS extends z.ZodType>(
  options: { params: PS },
  handler: (context: QueryContext<z.infer<PS>>) => Promise<Response>,
): RouteHandler;
export function withMutation(
  first:
    | { params?: z.ZodType; body?: z.ZodType; invalidBody?: string }
    | ((context: never) => Promise<Response>),
  second?: (context: never) => Promise<Response>,
): RouteHandler {
  const options = typeof first === "function" ? {} : first;
  const { params: paramsSchema, body: bodySchema } = options;
  const invalidBody = options.invalidBody ?? "Invalid request body.";
  const handler = (typeof first === "function" ? first : second!) as (
    context: MutationContext<unknown, unknown>,
  ) => Promise<Response>;
  return async (request, routeArgs) => {
    if (!isTrustedMutationOrigin(request)) {
      return Response.json({ error: "Untrusted request origin." }, { status: 403 });
    }
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const params = await resolveParams(paramsSchema, routeArgs);
    if (params.kind === "invalid") return Response.json({ error: "Not found" }, { status: 404 });
    const context = { request, session, params: params.value, data: undefined as unknown };
    if (bodySchema) {
      const parsed = bodySchema.safeParse(await request.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: invalidBody }, { status: 400 });
      context.data = parsed.data;
    }
    try {
      return await handler(context);
    } catch (error) {
      if (!(error instanceof SyncBusyError)) throw error;
      return Response.json(
        { error: error.message },
        { status: 503, headers: { "Retry-After": "1" } },
      );
    }
  };
}

async function resolveParams(
  schema: z.ZodType | undefined,
  routeArgs: RouteArgs | undefined,
): Promise<{ kind: "ok"; value: unknown } | { kind: "invalid" }> {
  const raw = routeArgs ? await routeArgs.params : {};
  if (!schema) return { kind: "ok", value: raw };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid" };
  return { kind: "ok", value: parsed.data };
}
