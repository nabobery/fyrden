import http from "k6/http";
import { authHeaders, expectStatus, origin, params, record, repo, scenarioOptions } from "./lib.js";

expectStatus(200);

export const options = scenarioOptions(150, 500, 2);

export default function () {
  const base = `${origin()}/api/repos/${repo()}`;
  record(
    http.get(
      `${base}/branches?per_page=100`,
      params("GET /repos/{owner}/{repo}/branches", authHeaders()),
    ),
    200,
  );
  record(
    http.get(`${base}/tags?per_page=100`, params("GET /repos/{owner}/{repo}/tags", authHeaders())),
    200,
  );
}
