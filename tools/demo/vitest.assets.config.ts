import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["assets/**/*.assets.ts"],
    testTimeout: 900_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
