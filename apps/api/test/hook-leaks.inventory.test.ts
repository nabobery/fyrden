import { describe, expect, it } from "vitest";
import { MODULE_HOOKS } from "./setup/hook-leaks.js";

const SOURCES = import.meta.glob("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("the hook-leak guard", () => {
  it("lists every module's exported test hooks", () => {
    const exported = Object.entries(SOURCES).flatMap(([path, source]) =>
      [...source.matchAll(/^export const (\w+Hooks)\b/gm)].map(
        (match) => `${path.replace("../src/", "")} ${match[1]}`,
      ),
    );
    const listed = Object.entries(MODULE_HOOKS).flatMap(([module, objects]) =>
      Object.keys(objects).map((name) => `${module} ${name}`),
    );
    expect(exported.length).toBeGreaterThan(0);
    expect(listed.sort()).toEqual(exported.sort());
  });
});
