import type { Context, Hono, MiddlewareHandler } from "hono";
import { orgFor } from "../accounts/account.js";
import type { ArchiveObjectAnswer } from "../do/org/export-job.js";
import { contentDispositionFor } from "../http/content-disposition.js";
import { problem } from "../http/problem.js";
import { downloadPlan } from "../http/range.js";
import { type AuthVariables, requireAuth } from "../middleware/auth.js";
import { hasPermission, OperationError, rateLimitKey } from "../ops/execute.js";
import { API_PREFIX, opContext } from "./mount.js";

type AppContext = Context<{ Bindings: Env; Variables: AuthVariables }>;

const EXPORT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Longer than any archive path (`repos/<rep_id>/assets/<id>`). */
const MAX_PATH_LENGTH = 256;

const REFUSALS: Record<
  Exclude<ArchiveObjectAnswer, { ok: true }>["code"],
  { status: 404 | 409; detail: string }
> = {
  export_not_found: { status: 404, detail: "No such export." },
  export_not_published: {
    status: 409,
    detail: "The export is not published; only a published export's archive can be downloaded.",
  },
  file_not_found: { status: 404, detail: "The export's archive has no file at this path." },
};

const DOWNLOAD_HEADERS = {
  "Accept-Ranges": "bytes",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const NOT_STORED = "private, no-store, no-transform";

const notStored: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set("Cache-Control", NOT_STORED);
};

const contentTypeOf = (path: string) =>
  path.endsWith(".json")
    ? "application/json"
    : path.endsWith(".jsonl")
      ? "application/jsonl"
      : "application/octet-stream";

/**
 * Only the strong ETag validates a download: the date conditions are
 * dropped, since the archive's files have no modification time of their own.
 */
function withoutDateConditions(request: Request) {
  const headers = new Headers(request.headers);
  headers.delete("If-Modified-Since");
  headers.delete("If-Unmodified-Since");
  return { method: request.method, headers };
}

/**
 * `GET /api/orgs/{org}/exports/{export_id}/archive/{path}`: one file of a
 * published export's archive, streamed from the assets bucket, at a path
 * the archive names. Owners only (`organization_exports:read`), as users.
 */
async function downloadArchiveFile(c: AppContext): Promise<Response> {
  const ctx = opContext(c);
  if (!(await c.env.RATE_LIMIT_READ.limit({ key: rateLimitKey(ctx.auth) })).success)
    return problem(c, 429, "rate_limited", "Too many requests for this token.", {
      "Retry-After": "60",
    });
  if (ctx.auth.principalType !== "user")
    return problem(
      c,
      403,
      "principal_type_not_allowed",
      `${ctx.auth.principalType} principals cannot download exports.`,
    );
  if (!hasPermission("organization_exports:read", ctx.auth))
    return problem(c, 403, "missing_permission", "Downloads need organization_exports:read.");
  const { org: handle, export_id: exportId, path } = c.req.param() as Record<string, string>;
  let orgId: string;
  try {
    orgId = (await orgFor(ctx, handle ?? "", "organization_exports:read")).id;
  } catch (error) {
    if (error instanceof OperationError) return problem(c, error.status, error.code, error.message);
    throw error;
  }
  if (!EXPORT_ID.test(exportId ?? ""))
    return problem(c, 404, "export_not_found", REFUSALS.export_not_found.detail);
  if (!path || path.length > MAX_PATH_LENGTH)
    return problem(c, 404, "file_not_found", REFUSALS.file_not_found.detail);
  ctx.metrics.count("do.request", { class: "OrgDO", method: "exportArchiveObject" });
  const named = await c.env.ORG.getByName(orgId).exportArchiveObject(exportId as string, path);
  if (!named.ok) {
    const refusal = REFUSALS[named.code];
    return problem(c, refusal.status, named.code, refusal.detail);
  }
  const etag = `"${named.sha256}"`;
  const changed = (object: R2Object | null) => {
    c.get("log").error("an export's archive file is gone or changed", {
      orgId,
      exportId,
      path,
      size: object?.size ?? null,
    });
    return problem(
      c,
      409,
      "archive_changed",
      "The archive's file is gone or no longer holds the bytes the export published.",
    );
  };
  const holdsPublished = (object: R2Object) =>
    object.etag === named.etag && object.size === named.bytes;
  const plan = downloadPlan(
    withoutDateConditions(c.req.raw),
    { etag, lastModified: 0, size: named.bytes },
    Date.now(),
  );
  if (c.req.method === "HEAD" || (plan.status !== 200 && plan.status !== 206)) {
    ctx.metrics.count("r2.class_b", { bucket: "fyrden-assets", op: "head_export_download" });
    const head = await c.env.ASSETS.head(named.key);
    if (head === null || !holdsPublished(head)) return changed(head);
  }
  if (plan.status === 304 || plan.status === 412)
    return new Response(null, {
      status: plan.status,
      headers: { ...DOWNLOAD_HEADERS, ETag: etag },
    });
  if (plan.status === 416)
    return new Response(null, {
      status: 416,
      headers: { ...DOWNLOAD_HEADERS, ETag: etag, "Content-Range": plan.contentRange },
    });
  const length = plan.status === 206 ? plan.length : named.bytes;
  const headers: Record<string, string> = {
    ...DOWNLOAD_HEADERS,
    ETag: etag,
    "Content-Type": contentTypeOf(path),
    "Content-Disposition": contentDispositionFor(path.slice(path.lastIndexOf("/") + 1)),
    "Content-Length": String(length),
    ...(plan.status === 206 && { "Content-Range": plan.contentRange }),
  };
  if (c.req.method === "HEAD") return new Response(null, { status: plan.status, headers });
  ctx.metrics.count("r2.class_b", { bucket: "fyrden-assets", op: "get_export" });
  const object = await c.env.ASSETS.get(named.key, {
    onlyIf: { etagMatches: named.etag },
    ...(plan.status === 206 && { range: { offset: plan.offset, length: plan.length } }),
  });
  if (object === null || !("body" in object)) return changed(object);
  if (!holdsPublished(object)) {
    await object.body.cancel();
    return changed(object);
  }
  return new Response(object.body.pipeThrough(new FixedLengthStream(length)), {
    status: plan.status,
    headers,
  });
}

export function mountOrgExports(app: Hono<{ Bindings: Env; Variables: AuthVariables }>): void {
  app.get(
    `${API_PREFIX}/orgs/:org/exports/:export_id/archive/:path{.+}`,
    notStored,
    requireAuth("by-method"),
    downloadArchiveFile,
  );
}
