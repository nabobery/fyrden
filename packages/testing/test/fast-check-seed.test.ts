import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { propertySeed } from "../src/fast-check-seed.js";

afterEach(() => vi.unstubAllEnvs());

describe("propertySeed", () => {
  it("keeps the fixed seed unless FYRDEN_FC_SEED names another", () => {
    vi.stubEnv("FYRDEN_FC_SEED", undefined);
    expect(propertySeed(4)).toBe(4);
    vi.stubEnv("FYRDEN_FC_SEED", "");
    expect(propertySeed(4)).toBe(4);
    vi.stubEnv("FYRDEN_FC_SEED", "-77");
    expect(propertySeed(4)).toBe(-77);
  });

  it.each(["1.5", "x", "2147483648", " 1"])("refuses %j, which is no 32-bit integer", (seed) => {
    vi.stubEnv("FYRDEN_FC_SEED", seed);
    expect(() => propertySeed(4)).toThrow(/32-bit integer/);
  });

  it("sets fast-check's global seed when loaded", () => {
    expect(fc.readConfigureGlobal().seed).toBe(propertySeed(1));
  });
});
