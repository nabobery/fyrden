import { describe, expect, it } from "vitest";
import { registry } from "../src/registry.js";

const ofClass = (rateClass: string) =>
  registry
    .filter((op) => op.rateLimit === rateClass)
    .map((op) => op.id)
    .sort();

describe("the expensive rate class", () => {
  it("holds exactly these operations", () => {
    expect(ofClass("expensive")).toEqual(
      [
        "actions.workflows.dispatch",
        "admin.ci.secrets.rewrap",
        "admin.effects.repair",
        "admin.events.replay",
        "admin.restore.reconciliation",
        "admin.search.backfill",
        "admin.search.check_index",
        "admin.search.rebuild_index",
        "admin.webhooks.reseal",
        "imports.create",
        "orgs.exports.create",
        "pulls.branch.update",
        "pulls.conflicts.get",
        "pulls.conflicts.resolve",
        "pulls.create",
        "pulls.merge",
        "repos.blame.get",
        "repos.delete_many",
        "repos.generate",
        "repos.transfer",
        "stacks.get",
        "stacks.land",
      ].sort(),
    );
  });

  it("leaves issue and comment creates, and job log pages, on the write class", () => {
    const classOf = (id: string) => registry.find((op) => op.id === id)?.rateLimit;
    for (const id of [
      "issues.create",
      "issues.comments.create",
      "pulls.comments.create",
      "pulls.reviews.create",
      "actions.runs.jobs.logs.read",
    ])
      expect([id, classOf(id)]).toEqual([id, "write"]);
  });
});
