import { redirect } from "react-router";
import { apiDownload, signInUrl } from "../lib/api.server.js";
import { NO_STORE, plainText } from "../lib/plain-text.server.js";
import { runsApi } from "../lib/runs.js";
import type { Route } from "./+types/repo.run-artifact";

const ARTIFACT_ID = /^[1-9][0-9]{0,9}$/;
const MAX_ARTIFACT_ID = 2 ** 31 - 1;

function refusalWords(status: number): string {
  switch (status) {
    case 403:
    case 404:
      return "This artifact no longer exists, or you cannot read it.";
    case 410:
      return "This artifact has expired.";
    case 429:
      return "Too many artifact downloads right now; try again later.";
    case 503:
      return "The artifact cannot be read right now; try again shortly.";
    default:
      return "The artifact could not be downloaded; try again shortly.";
  }
}

/**
 * A run artifact's bytes as the API's zip route serves them, streamed with its headers.
 * Signed out, it sends to sign in and back here; any other refusal is one sentence.
 */
export async function loader({ request, context, params }: Route.LoaderArgs) {
  if (!ARTIFACT_ID.test(params.artifact_id) || Number(params.artifact_id) > MAX_ARTIFACT_ID)
    return plainText(404, "No such artifact.", null);
  const res = await apiDownload(
    context,
    request,
    `${runsApi(params.owner, params.repo)}/runs/${encodeURIComponent(params.run_id)}/artifacts/${params.artifact_id}/zip`,
  );
  if (res.status === 401)
    throw redirect(signInUrl(request), { headers: { "Cache-Control": NO_STORE } });
  if (res.ok) return res;
  const status = [403, 404, 410, 429, 503].includes(res.status) ? res.status : 502;
  return plainText(status, refusalWords(res.status), res.headers.get("Retry-After"));
}
