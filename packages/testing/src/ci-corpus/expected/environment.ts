import type { CorpusCase } from "../types.js";

export default {
  id: "environment",
  proves: [
    { feature: "jobs.<job_id>.environment" },
    { feature: "jobs.<job_id>.environment.name" },
    {
      feature: "jobs.<job_id>.environment.url",
      level: "parse",
      why: "Fyrden makes no deployment records, so the URL is kept and shown nowhere.",
    },
    {
      feature: "jobs.<job_id>.environment.deployment",
      level: "parse",
      why: "Fyrden makes no deployment records, with or without it.",
    },
  ],
  tiers: ["parse", "runner"],
  trigger: "push",
  setup: {
    vars: { CORPUS_SHARED: "from-repository" },
    environment: {
      name: "corpus-env",
      secrets: ["CORPUS_ENV_SECRET"],
      vars: { CORPUS_SHARED: "from-environment" },
    },
  },
  runner: { cache: "on", tasks: 1 },
  expect: {
    parse: "ok",
    model: {
      jobs: [
        {
          environment: {
            name: { value: "corpus-env" },
            url: { value: "https://deploy.example.invalid" },
            deployment: false,
          },
        },
      ],
    },
    plan: { jobs: ["deploy"] },
    run: {
      conclusion: "success",
      jobs: {
        deploy: {
          conclusion: "success",
          log: {
            has: ["environment secret [***]", "variable from-environment"],
            never: ["variable from-repository"],
          },
        },
      },
    },
  },
} as const satisfies CorpusCase;
