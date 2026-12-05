import http from "k6/http";
import { expectStatus, origin, params, record, scenarioOptions } from "./lib.js";

expectStatus(200);

export const options = scenarioOptions(6, 1500);

export default function () {
  const res = http.get(`${origin()}/healthz`, params("GET /healthz"));
  record(res, 200);
}
