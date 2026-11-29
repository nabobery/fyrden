import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ACTION_PINS,
  CAPACITY_WORKLOADS,
  CASES,
  capacitySource,
  FORGE_ACTION,
  IMAGE_PINS,
  workflowSource,
} from "@fyrden/testing/ci-corpus";
import { describe, expect, it } from "vitest";
import { RUNNER_SHA256 } from "../runner/binary.ts";

const root = resolve(import.meta.dirname, "../../..");
const sources = [
  ...CASES.flatMap((c) => [workflowSource(c.id), ...Object.values(c.setup?.files ?? {})]),
  ...CAPACITY_WORKLOADS.map(capacitySource),
];
const remoteUses = sources.flatMap((text) =>
  [...text.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)]
    .map((m) => m[1] ?? "")
    .filter((ref) => !ref.startsWith("./") && !ref.startsWith("docker://") && ref.includes("@"))
    // A forge action is made by the driver beside its case, never fetched from github.com.
    .filter((ref) => !ref.startsWith(`${FORGE_ACTION}@`)),
);
const images = sources.flatMap((text) => [
  ...[...text.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) => m[1] ?? ""),
  ...[...text.matchAll(/uses:\s*docker:\/\/(\S+)/g)].map((m) => m[1] ?? ""),
]);
const workflow = (name: string) => readFileSync(resolve(root, ".github/workflows", name), "utf8");

describe("the page's pins and what CI runs", () => {
  it("runs only the pinned action commits, and uses every one", () => {
    const pinned = (ref: string) =>
      ACTION_PINS.some(
        (p) =>
          (ref.startsWith(`${p.action}@`) || ref.startsWith(`${p.action}/`)) &&
          ref.endsWith(`@${p.commit}`),
      );
    const refusedForms = new Set(
      CASES.filter((c) => c.expect.parse !== "ok").flatMap((c) =>
        [...workflowSource(c.id).matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]),
      ),
    );
    const run = remoteUses.filter((ref) => !refusedForms.has(ref));
    expect(run.filter((ref) => !pinned(ref))).toEqual([]);
    for (const p of ACTION_PINS)
      expect(
        run.some((ref) => ref.endsWith(`@${p.commit}`)),
        `${p.action} ${p.tag}`,
      ).toBe(true);
  });

  it("runs only the pinned images, and uses every one", () => {
    const pinned = Object.values(IMAGE_PINS) as string[];
    expect(images.filter((image) => !pinned.includes(image))).toEqual([]);
    for (const [role, image] of Object.entries(IMAGE_PINS))
      if (role !== "job") expect(images, role).toContain(image);
  });

  it("runs the corpus nightly on exactly the pinned runner versions, and on a pull request on one of them", () => {
    const nightly = workflow("nightly.yml");
    const start = nightly.indexOf("\n  corpus:");
    const next = nightly.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    const job = nightly.slice(start, next === -1 ? undefined : start + 1 + next);
    expect(job).toMatch(
      /RUNNER_VERSION: \$\{\{ matrix\.version \}\}\n\s+run: pnpm --filter @fyrden\/ci-tools test:corpus/,
    );
    const versions = /version:\s*\[([^\]]*)\]/.exec(job)?.[1] ?? "";
    expect(
      versions
        .split(",")
        .map((v) => v.trim().replaceAll('"', ""))
        .sort(),
    ).toEqual(Object.keys(RUNNER_SHA256).sort());
    const ci = workflow("ci.yml");
    const step = ci.slice(ci.indexOf("Workflow corpus on gitea/runner"));
    const pr = /RUNNER_VERSION:\s*"([^"]+)"/.exec(step)?.[1];
    expect(Object.keys(RUNNER_SHA256)).toContain(pr);
    expect(step.indexOf("test:corpus")).toBeGreaterThan(-1);
  });
});
