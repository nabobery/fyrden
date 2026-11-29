import { describe, expect, it } from "vitest";
import { ACTIONS_ACCESS_LEVELS, actionsAccessFits } from "../../src/ci/actions-access.js";

describe("actionsAccessFits", () => {
  it("lists GitHub's levels for a repository outside an enterprise", () => {
    expect(ACTIONS_ACCESS_LEVELS).toEqual(["none", "user", "organization"]);
  });

  it("accepts none for either owner", () => {
    expect(actionsAccessFits("none", "user")).toBe(true);
    expect(actionsAccessFits("none", "org")).toBe(true);
  });

  it("accepts user only on a user's repository", () => {
    expect(actionsAccessFits("user", "user")).toBe(true);
    expect(actionsAccessFits("user", "org")).toBe(false);
  });

  it("accepts organization only on an organization's repository", () => {
    expect(actionsAccessFits("organization", "org")).toBe(true);
    expect(actionsAccessFits("organization", "user")).toBe(false);
  });
});
