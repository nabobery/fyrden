import { defineConfig } from "vitest/config";
import { balancedShards } from "../../../../../apps/api/test/setup/balanced-shards.ts";

// Two heavy files a path-hash split could put together; the rest light.
export default defineConfig({
  plugins: [
    balancedShards({
      "a.case.ts": 50,
      "b.case.ts": 40,
      "c.case.ts": 30,
      "d.case.ts": 20,
      "e.case.ts": 5,
      "f.case.ts": 5,
      "g.case.ts": 5,
    }),
  ],
  test: { include: ["*.case.ts"], fileParallelism: false },
});
