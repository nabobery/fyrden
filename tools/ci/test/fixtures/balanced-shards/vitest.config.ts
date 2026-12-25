import { defineConfig } from "vitest/config";
import { balancedShards } from "../../../../../apps/api/test/setup/balanced-shards.ts";

// Two heavy files a path-hash split could put together; the rest light. Two
// projects, as the API has, each registering the plugin.
const weights = {
  "a.case.ts": 50,
  "b.case.ts": 40,
  "c.case.ts": 30,
  "d.case.ts": 20,
  "e.case.ts": 5,
  "f.case.ts": 5,
  "g.case.ts": 5,
};

export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      { plugins: [balancedShards(weights)], test: { name: "one", include: ["[a-d].case.ts"] } },
      { plugins: [balancedShards(weights)], test: { name: "two", include: ["[e-h].case.ts"] } },
    ],
  },
});
