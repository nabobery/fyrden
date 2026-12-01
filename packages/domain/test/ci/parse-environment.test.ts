// `jobs.<job_id>.environment`: a literal name, or `{ name, url?, deployment? }`
// (verified: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idenvironment).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseWorkflow } from "../../src/ci/parse.js";

const encoder = new TextEncoder();
const parse = (text: string) => parseWorkflow(".github/workflows/ci.yml", encoder.encode(text));
const job = (jobLines: string) =>
  `on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n${jobLines}    steps:\n      - run: echo hi\n`;

function environmentOf(text: string) {
  const parsed = parse(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors, null, 2));
  return parsed.workflow.jobs[0]?.environment;
}

function errorsOf(text: string) {
  const parsed = parse(text);
  if (parsed.ok) throw new Error("parsed without errors");
  return parsed.errors.map(({ code, feature, path }) => ({ code, feature, path }));
}

describe("jobs.<job_id>.environment", () => {
  it("takes a literal name", () => {
    expect(environmentOf(job("    environment: production\n"))).toMatchObject({
      name: { value: "production" },
    });
  });

  it("takes a mapping with a name, a url and deployment", () => {
    const env = environmentOf(
      job(
        "    environment:\n      name: Staging\n      url: ${{ steps.deploy.outputs.url }}\n      deployment: false\n",
      ),
    );
    expect(env).toMatchObject({
      name: { value: "Staging" },
      url: { value: "${{ steps.deploy.outputs.url }}" },
      deployment: false,
    });
  });

  it("needs a name in the mapping form", () => {
    expect(errorsOf(job("    environment:\n      url: https://x\n"))).toEqual([
      {
        code: "missing_key",
        feature: "jobs.<job_id>.environment.name",
        path: "jobs.deploy.environment.name",
      },
    ]);
  });

  it("refuses an expression in the name, in either form", () => {
    for (const lines of [
      "    environment: ${{ matrix.target }}\n",
      "    environment: prod-${{ github.ref_name }}\n",
      "    environment:\n      name: ${{ inputs.target }}\n",
    ])
      expect(
        errorsOf(job(lines)).map((e) => e.code),
        lines,
      ).toEqual(["expression_not_allowed"]);
  });

  it("says a literal name is Fyrden's rule, since GitHub evaluates some contexts there", () => {
    for (const lines of [
      "    environment: ${{ matrix.target }}\n",
      "    environment:\n      name: ${{ matrix.target }}\n",
    ]) {
      const parsed = parse(job(lines));
      const message = parsed.ok ? "" : (parsed.errors[0]?.message ?? "");
      expect(message, lines).toContain("Fyrden requires a literal environment name");
      expect(message, lines).not.toContain("GitHub evaluates `${{ }}` only in the keys");
    }
  });

  it("refuses an expression reached through an alias, in name and in deployment", () => {
    const text = (field: string) =>
      `on: push\nx-anchor: &e \${{ inputs.target }}\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment:\n      name: ${field === "name" ? "*e" : "p"}\n${field === "deployment" ? "      deployment: *e\n" : ""}    steps:\n      - run: echo hi\n`;
    for (const field of ["name", "deployment"])
      expect(
        errorsOf(text(field)).filter((e) => e.path.startsWith("jobs.")),
        field,
      ).toEqual([
        {
          code: "expression_not_allowed",
          feature: `jobs.<job_id>.environment.${field}`,
          path: `jobs.deploy.environment.${field}`,
        },
      ]);
  });

  it("refuses a name no environment can have", () => {
    expect(errorsOf(job("    environment: '..'\n")).map((e) => e.code)).toEqual(["invalid_value"]);
    expect(errorsOf(job(`    environment: ${"x".repeat(256)}\n`)).map((e) => e.code)).toEqual([
      "invalid_value",
    ]);
  });

  it("refuses an expression in deployment, and keys it does not know", () => {
    expect(
      errorsOf(job("    environment:\n      name: p\n      deployment: ${{ true }}\n")).map(
        (e) => e.code,
      ),
    ).toEqual(["expression_not_allowed"]);
    expect(
      errorsOf(job("    environment:\n      name: p\n      wait: 1\n")).map((e) => e.code),
    ).toEqual(["unknown_key"]);
  });

  it("refuses a list or a number for the whole value", () => {
    expect(errorsOf(job("    environment: [a]\n")).map((e) => e.code)).toEqual(["invalid_type"]);
  });

  it("keeps any literal name it accepts exactly as written", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z][A-Za-z0-9_/-]{0,30}$/), (name) => {
        expect(environmentOf(job(`    environment: '${name}'\n`))?.name.value).toBe(name);
      }),
    );
  });
});

describe("workflow_dispatch inputs of type environment", () => {
  it("stay refused", () => {
    const parsed = parse(
      "on:\n  workflow_dispatch:\n    inputs:\n      target:\n        type: environment\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo\n",
    );
    expect(parsed.ok || parsed.errors.map((e) => e.code)).toEqual(["unsupported_value"]);
  });
});
