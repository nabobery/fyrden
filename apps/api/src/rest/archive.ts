import { currentInvocation } from "@fyrden/adapters-cloudflare/obs";
import type { Hono } from "hono";
import type { ArchiveFormat } from "../do/repo/archive.js";
import { notModified } from "../http/cache.js";
import { problem } from "../http/problem.js";
import { type AuthVariables, requireAuth } from "../middleware/auth.js";
import { API_PREFIX } from "./mount.js";
import { readAccess } from "./raw.js";

/** GitHub's archive routes and the format each serves. */
const ROUTES: readonly { route: string; format: ArchiveFormat; type: string; ext: string }[] = [
  { route: "tarball", format: "tar.gz", type: "application/gzip", ext: "tar.gz" },
  { route: "zipball", format: "zip", type: "application/zip", ext: "zip" },
];

/** How long a client should wait before asking again for an archive being built. */
const RETRY_AFTER_SECONDS = 5;

/**
 * `GET /api/repos/{owner}/{repo}/tarball[/{ref}]` and `/zipball[/{ref}]`:
 * a commit's files as `<owner>-<repo>-<short id>/...` (GitHub's tarball and
 * zipball), streamed from the segments the repository's object built; 202
 * with `Retry-After` while it is still building.
 */
export function mountArchives(app: Hono<{ Bindings: Env; Variables: AuthVariables }>): void {
  for (const { route, format, type, ext } of ROUTES) {
    for (const path of [`${route}`, `${route}/:ref{.+}`]) {
      app.get(`${API_PREFIX}/repos/:owner/:repo/${path}`, requireAuth("by-method"), async (c) => {
        const access = await readAccess(c, "download archives");
        if (access instanceof Response) return access;
        const { ctx, repo, ref } = access;
        ctx.metrics.count("do.request", { class: "RepoDO", method: "archive" });
        const prefix = `${repo.ownerHandle}-${repo.name}`;
        const archive = await c.env.REPO.getByName(repo.id).archive({
          ...(ref !== undefined && { ref }),
          format,
          prefix,
        });
        if (!archive.ok) return problem(c, archive.status, archive.code, archive.error);
        const status = archive.value;
        if (status.state === "building")
          return c.json({ state: "building", commit: status.commit, bytes: status.bytes }, 202, {
            "Retry-After": String(RETRY_AFTER_SECONDS),
          });
        const etag = `"${status.commit}.${ext}"`;
        const caching = { "Cache-Control": "private, no-cache" };
        // The client has it already: no segment is read.
        const unchanged = notModified(c.req.raw, etag, caching);
        if (unchanged) return unchanged;
        const filename = `${prefix}-${status.commit.slice(0, 7)}.${ext}`;
        const headers = {
          "Content-Type": type,
          "Content-Length": String(status.bytes),
          "Content-Disposition": `attachment; filename="${filename.replace(/["\\\r\n]/g, "_")}"`,
          "X-Content-Type-Options": "nosniff",
          ...caching,
          ETag: etag,
        };
        if (c.req.method === "HEAD") return new Response(null, { headers });
        const bucket = c.env.GIT;
        const { readable: body, writable } = new IdentityTransformStream();
        const release = currentInvocation()?.hold();
        c.executionCtx.waitUntil(
          (async () => {
            try {
              for (const key of status.keys) {
                let object: R2ObjectBody | null;
                try {
                  ctx.metrics.count("r2.class_b", { bucket: "fyrden-git", op: "get_archive" });
                  object = await bucket.get(key);
                  if (!object) throw new Error(`archive segment ${key} is missing`);
                } catch (error) {
                  c.get("log").error("archive segment read failed", {
                    repoId: repo.id,
                    key,
                    error,
                  });
                  throw error;
                }
                try {
                  await object.body.pipeTo(writable, { preventClose: true });
                } catch (error) {
                  c.get("log").warn("archive response ended early", {
                    repoId: repo.id,
                    key,
                    error,
                  });
                  throw error;
                }
              }
              await writable.close();
            } catch (error) {
              await writable.abort(error).catch(() => {});
            }
          })().finally(release),
        );
        return new Response(body, { headers });
      });
    }
  }
}
