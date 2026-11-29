import type { CorpusCase } from "../types.js";

const REFUSED = { code: "invalid_value", feature: "jobs.<job_id>.steps[*].uses" } as const;

export default {
  id: "uses-runner-forms",
  proves: [],
  tiers: ["parse"],
  trigger: "push",
  expect: {
    parse: {
      errors: [REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED],
    },
  },
} as const satisfies CorpusCase;
