import type { CorpusCase } from "../types.js";

export default {
  id: "uses-forge-action",
  proves: [{ feature: "jobs.<job_id>.steps[*].uses" }],
  tiers: ["parse", "runner"],
  trigger: "push",
  setup: {
    forgeAction: {
      "action.yml": [
        "name: greet from the forge",
        "inputs:",
        "  who:",
        "    required: true",
        "runs:",
        "  using: composite",
        "  steps:",
        '    - run: echo "forge action greets $WHO"',
        "      shell: bash",
        "      env:",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: an action expression, as plain text
        "        WHO: ${{ inputs.who }}",
        "",
      ].join("\n"),
    },
  },
  runner: { cache: "on", tasks: 1 },
  expect: {
    parse: "ok",
    plan: { jobs: ["forge"] },
    run: {
      conclusion: "success",
      jobs: { forge: { conclusion: "success", log: { has: ["forge action greets corpus"] } } },
    },
  },
} as const satisfies CorpusCase;
