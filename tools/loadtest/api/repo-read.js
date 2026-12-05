import http from "k6/http";
import { authHeaders, expectStatus, origin, params, record, repo, scenarioOptions } from "./lib.js";

expectStatus(200);

export const options = scenarioOptions(300, 500);

export default function () {
  const res = http.get(
    `${origin()}/api/repos/${repo()}`,
    params("GET /repos/{owner}/{repo}", authHeaders()),
  );
  record(res, 200);
}
