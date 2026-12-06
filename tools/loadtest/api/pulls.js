import http from "k6/http";
import {
  authHeaders,
  errors,
  expectStatus,
  origin,
  params,
  record,
  repo,
  scenarioOptions,
} from "./lib.js";

expectStatus(200);

export const options = scenarioOptions(150, 800, 2);

export default function () {
  const base = `${origin()}/api/repos/${repo()}`;
  const list = http.get(`${base}/pulls?state=all&per_page=30`, params("GET /pulls", authHeaders()));
  record(list, 200);
  if (list.status !== 200) return;
  const first = list.json("pull_requests.0.number");
  if (typeof first !== "number") {
    errors.add(true);
    return;
  }
  record(http.get(`${base}/pulls/${first}`, params("GET /pulls/{number}", authHeaders())), 200);
}
