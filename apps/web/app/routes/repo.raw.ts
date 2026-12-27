import { apiDownload, signInRedirect } from "../lib/api.server.js";
import { refAndPath } from "../lib/target.js";
import { encodePath } from "../lib/types.js";
import type { Route } from "./+types/repo.raw";

function isDocumentNavigation(request: Request): boolean {
  const mode = request.headers.get("Sec-Fetch-Mode");
  if (mode !== null) return mode === "navigate";
  return (request.headers.get("Accept") ?? "").includes("text/html");
}

/** A file's bytes, as a download (never rendered on this origin). */
export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { ref, path } = refAndPath(request);
  const base = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`;
  const res = await apiDownload(
    context,
    request,
    `${base}/raw/${encodePath(path)}?ref=${encodeURIComponent(ref)}`,
  );
  if (res.status === 401 && isDocumentNavigation(request))
    throw signInRedirect(request, { headers: { "Cache-Control": "private, no-store" } });
  return res;
}
