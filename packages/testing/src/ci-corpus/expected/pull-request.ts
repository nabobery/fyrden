import { PULL_REQUEST_HEAD } from "../shared.js";
import type { CorpusCase } from "../types.js";

export default {
  id: "pull-request",
  proves: [
    { feature: "on.pull_request" },
    { feature: "on.pull_request.types" },
    { feature: "on.pull_request.types", value: "labeled" },
  ],
  tiers: ["parse", "runner"],
  trigger: "pull_request",
  setup: { label: "corpus" },
  runner: { cache: "on", tasks: 1 },
  expect: {
    parse: "ok",
    plan: { jobs: ["pr"] },
    run: {
      conclusion: "success",
      jobs: {
        pr: {
          conclusion: "success",
          log: { has: [`refs ${PULL_REQUEST_HEAD} into main on [labeled]`] },
        },
      },
    },
  },
} as const satisfies CorpusCase;
