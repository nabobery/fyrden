import http from "k6/http";
import { authHeaders, expectStatus, origin, params, record, repo, scenarioOptions } from "./lib.js";

expectStatus(201);

export const options = scenarioOptions(60, 1000);

export default function () {
  const res = http.post(
    `${origin()}/api/repos/${repo()}/issues`,
    JSON.stringify({ title: `load ${__VU}-${__ITER}`, body: "Opened by the load harness." }),
    params(
      "POST /repos/{owner}/{repo}/issues",
      authHeaders({ "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }),
    ),
  );
  record(res, 201);
}
