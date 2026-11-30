import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const kinds = ["instructions", "pre-merge-checks"] as const;
type Kind = (typeof kinds)[number];

const SCHEMA_PATH = "packages/testing/test/fixtures/coderabbit-schema.v3.json";
const SCHEMA_SHA256 = "048c6c27213cd81f50a86955f306d305000e09052e40647914834144b5023fab";
const EXPECTED_EXCLUSIONS = ["!**/worker-configuration.d.ts", "!packages/sdk/src/generated.ts"];
const ALLOWED_POSITIVE_OVERRIDES = ["**/pnpm-lock.yaml"];
const SCOPED_CHECK_IDS = [
  "dependency-pinning",
  "migration-forward-only",
  "operation-authz-completeness",
];

type JsonSchema = {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  patternProperties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
};

const v3SchemaText = read(SCHEMA_PATH);
const v3Schema = JSON.parse(v3SchemaText) as JsonSchema;

function validateSchema(value: unknown, schema: JsonSchema, path = "$"): string[] {
  const errors: string[] = [];
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not in enum`);
  }
  if (schema.anyOf) {
    const matched = schema.anyOf.some((branch) => validateSchema(value, branch, path).length === 0);
    if (!matched) errors.push(`${path}: value matched no anyOf branch`);
    return errors;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    const matches = types.some((expected) =>
      expected === "integer"
        ? typeof value === "number" && Number.isInteger(value)
        : actual === expected,
    );
    if (!matches) {
      errors.push(`${path}: expected ${types.join("|")}, got ${actual}`);
      return errors;
    }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: ${JSON.stringify(value)} failed pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (const [index, item] of value.entries()) {
        errors.push(...validateSchema(item, schema.items, `${path}[${index}]`));
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${path}: missing required key ${key}`);
    }
    const patternEntries = Object.entries(schema.patternProperties ?? {}).map(
      ([pattern, subschema]) => [new RegExp(pattern), subschema] as const,
    );
    for (const [key, entry] of Object.entries(record)) {
      if (schema.propertyNames) {
        errors.push(...validateSchema(key, schema.propertyNames, `${path}.${key}#name`));
      }
      let matched = false;
      if (schema.properties && key in schema.properties) {
        matched = true;
        errors.push(
          ...validateSchema(entry, schema.properties[key] as JsonSchema, `${path}.${key}`),
        );
      }
      for (const [regex, subschema] of patternEntries) {
        if (regex.test(key)) {
          matched = true;
          errors.push(...validateSchema(entry, subschema, `${path}.${key}`));
        }
      }
      if (!matched) {
        if (schema.additionalProperties === false) {
          errors.push(`${path}: unknown key ${key}`);
        } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
          errors.push(...validateSchema(entry, schema.additionalProperties, `${path}.${key}`));
        }
      }
    }
  }
  return errors;
}

function mapping(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a YAML mapping");
  }
  return value as Record<string, unknown>;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("Expected an array of strings");
  }
  return value;
}

function boundedText(value: unknown, limit: number): asserts value is string {
  expect(typeof value).toBe("string");
  expect((value as string).trim().length).toBeGreaterThan(0);
  expect((value as string).length).toBeLessThanOrEqual(limit);
}

function onlyKeys(value: Record<string, unknown>, allowed: string[]) {
  expect(Object.keys(value).filter((key) => !allowed.includes(key))).toEqual([]);
}

function relativePattern(pattern: string) {
  const path = pattern.replace(/^!/, "");
  expect(path.length).toBeGreaterThan(0);
  expect(isAbsolute(path)).toBe(false);
  expect(path).not.toContain("..");
  expect(path).not.toMatch(/^[A-Za-z]:|\\/);
}

function guidelineFilesFrom(config: Record<string, unknown>): string[] {
  const behavior = mapping(mapping(config.reviews).behavior);
  const guidelines = mapping(behavior.code_guidelines);
  expect(guidelines.enabled).toBe(true);
  expect(Array.isArray(guidelines.filePatterns)).toBe(true);
  const entries = guidelines.filePatterns as unknown[];
  expect(entries.length).toBeGreaterThan(0);
  const files: string[] = [];
  for (const entry of entries) {
    const guideline = mapping(entry);
    onlyKeys(guideline, ["files", "applyTo"]);
    boundedText(guideline.files, 1000);
    boundedText(guideline.applyTo, 1000);
    for (const file of guideline.files.split(",").map((item) => item.trim())) {
      relativePattern(file);
      files.push(file);
    }
  }
  return files;
}

function validateConfig(source: string) {
  const config = mapping(parse(source));
  expect(validateSchema(config, v3Schema)).toEqual([]);
  expect(config.version).toBe(3);
  expect(config.inheritance).toBe(false);
  const reviews = mapping(config.reviews);
  const behavior = mapping(reviews.behavior);
  const approvals = mapping(behavior.auto_approvals);
  expect(approvals).toEqual({
    enabled: false,
    allow_author_approval: false,
    override_requested_reviewers_only: true,
  });
  const filters = strings(behavior.path_filters);
  for (const filter of filters) relativePattern(filter);
  const exclusions = filters.filter((filter) => filter.startsWith("!"));
  const positive = filters.filter((filter) => !filter.startsWith("!"));
  expect([...exclusions].sort()).toEqual([...EXPECTED_EXCLUSIONS].sort());
  expect([...positive].sort()).toEqual([...ALLOWED_POSITIVE_OVERRIDES].sort());
  boundedText(behavior.merge_risk_instructions, 3000);
  boundedText(behavior.security_risk_instructions, 3000);
  boundedText(mapping(config.fun).tone_instructions, 250);
  for (const file of guidelineFilesFrom(config)) {
    if (!/[*!?{}[\]]/.test(file)) {
      expect(existsSync(resolve(root, file)), file).toBe(true);
      expect(statSync(resolve(root, file)).isFile(), file).toBe(true);
    }
  }
}

interface Document {
  file: string;
  source: string;
}

function parseFrontMatter(
  file: string,
  source: string,
): { metadata: Record<string, unknown>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(source);
  if (!match) throw new Error(`${file}: missing YAML front matter`);
  return {
    metadata: mapping(parse(match[1] as string)),
    body: match[2] as string,
  };
}

function validateDocuments(kind: Kind, documents: Document[]) {
  expect(documents.length).toBeGreaterThan(0);
  const ids = new Set<string>();
  const isCheck = kind === "pre-merge-checks";
  for (const { file, source } of documents) {
    const { metadata, body } = parseFrontMatter(file, source);
    onlyKeys(metadata, [
      "id",
      "name",
      "paths",
      "exclude",
      "enabled",
      ...(isCheck ? ["mode", "report"] : []),
    ]);
    expect(metadata.id, file).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/);
    const id = metadata.id as string;
    expect(ids.has(id), `${file}: duplicate id ${id}`).toBe(false);
    ids.add(id);
    boundedText(metadata.name, 50);
    if (!isCheck || SCOPED_CHECK_IDS.includes(id)) {
      expect(metadata.paths, file).toBeDefined();
    }
    if (metadata.paths !== undefined) {
      const patterns = strings(metadata.paths);
      expect(patterns.length, `${file}: paths must not be empty`).toBeGreaterThan(0);
      for (const pattern of patterns) relativePattern(pattern);
    }
    if (metadata.exclude !== undefined) {
      for (const pattern of strings(metadata.exclude)) relativePattern(pattern);
    }
    if (metadata.enabled !== undefined) expect(typeof metadata.enabled).toBe("boolean");
    if (isCheck) {
      expect(["off", "warning", "error"]).toContain(metadata.mode);
      expect(["platform", "coderabbit"]).toContain(metadata.report);
    }
    boundedText(body, isCheck ? 10000 : 20000);
  }
}

function documentsIn(kind: Kind): Document[] {
  const directory = resolve(root, ".coderabbit", kind);
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".md") && entry.name.toLowerCase() !== "readme.md")
    .map((entry) => {
      const file = resolve(entry.parentPath, entry.name);
      expect(entry.isFile(), file).toBe(true);
      return { file, source: read(file) };
    });
}

function parseJsonc(source: string): unknown {
  const withoutComments = source.replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(withoutComments);
}

describe("CodeRabbit V3 configuration", () => {
  it("keeps the vendored V3 schema intact and validates the repository policy offline", () => {
    const digest = createHash("sha256").update(v3SchemaText).digest("hex");
    expect(digest).toBe(SCHEMA_SHA256);
    validateConfig(read(".coderabbit.yaml"));
  });

  it.each(kinds)("validates every %s document, including nested files", (kind) => {
    validateDocuments(kind, documentsIn(kind));
  });

  it("starts every custom check as a warning on the platform and scopes route and lockfile checks", () => {
    const byId = new Map<string, Record<string, unknown>>();
    for (const { file, source } of documentsIn("pre-merge-checks")) {
      const { metadata } = parseFrontMatter(file, source);
      expect(metadata).toMatchObject({ mode: "warning", report: "platform" });
      byId.set(metadata.id as string, metadata);
    }
    for (const id of SCOPED_CHECK_IDS) {
      expect(strings(byId.get(id)?.paths).length, id).toBeGreaterThan(0);
    }
    expect(strings(byId.get("operation-authz-completeness")?.paths)).toEqual(
      expect.arrayContaining([
        "packages/api-contract/ops/**",
        "packages/domain/src/authz/**",
        "apps/api/src/repos/directory.ts",
        "apps/api/src/git/chunked/operations.ts",
        "apps/api/test/authz.repo-operations.test.ts",
        "apps/api/src/app.ts",
        "apps/api/src/ops/**",
        "apps/api/src/rest/**",
        "apps/api/src/mcp/**",
      ]),
    );
    expect(strings(byId.get("dependency-pinning")?.paths)).toContain("pnpm-lock.yaml");
  });

  it.each([
    ["instructions/api-authz-and-rpc", ["packages/domain/src/authz/**"]],
    [
      "pre-merge-checks/migration-forward-only",
      [
        "apps/api/migrations/**",
        "apps/api/src/do/schema/**",
        "apps/api/test/fixtures/do-schemas/**",
      ],
    ],
  ] as const)("keeps required review paths on %s", (document, paths) => {
    const file = `.coderabbit/${document}.md`;
    const { metadata } = parseFrontMatter(file, read(file));
    expect(strings(metadata.paths)).toEqual(expect.arrayContaining([...paths]));
  });

  it("requires shuffle verification for stateful changes and keeps determinism scoped to tests and config", () => {
    const statefulFile = ".coderabbit/instructions/stateful-do-and-migrations.md";
    const { body } = parseFrontMatter(statefulFile, read(statefulFile));
    expect(body).toContain("pnpm turbo run test:shuffle");

    const testsFile = ".coderabbit/instructions/tests-determinism.md";
    const { metadata } = parseFrontMatter(testsFile, read(testsFile));
    expect(strings(metadata.paths)).toEqual([
      "apps/**/test/**",
      "packages/**/test/**",
      "tools/ci/**",
      "**/vitest.config.*",
      "**/turbo.json",
      "biome.json",
    ]);
  });

  it("matches packages/testing/turbo.json exact doc inputs to referenced guidelines with no docs globs", () => {
    const config = mapping(parse(read(".coderabbit.yaml")));
    const referencedDocs = guidelineFilesFrom(config)
      .filter((file) => file.startsWith("docs/"))
      .sort();
    const turbo = parseJsonc(read("packages/testing/turbo.json")) as {
      tasks: Record<string, { inputs: string[] }>;
    };
    for (const taskName of ["test", "test:coverage"] as const) {
      const inputs = turbo.tasks[taskName]?.inputs ?? [];
      expect(inputs).toEqual(
        expect.arrayContaining([
          "$TURBO_ROOT$/.coderabbit.yaml",
          "$TURBO_ROOT$/.coderabbit/**/*.md",
          "$TURBO_ROOT$/SECURITY.md",
          "$TURBO_ROOT$/CONTRIBUTING.md",
        ]),
      );
      const docInputs = inputs
        .filter((entry) => entry.startsWith("$TURBO_ROOT$/docs/"))
        .map((entry) => entry.slice("$TURBO_ROOT$/".length))
        .sort();
      for (const entry of docInputs) {
        expect(entry, `${taskName}: ${entry}`).not.toMatch(/[*!?{}[\]]/);
      }
      expect(docInputs, taskName).toEqual(referencedDocs);
    }
  });

  it.each([
    [
      "auto_approvals.enabled set to true",
      (config: Record<string, unknown>) => {
        mapping(mapping(mapping(config.reviews).behavior).auto_approvals).enabled = true;
      },
    ],
    [
      "string in auto_review.enabled",
      (config: Record<string, unknown>) => {
        mapping(mapping(config.reviews).auto_review).enabled = "true";
      },
    ],
    [
      "unexpected migration exclusion in path_filters",
      (config: Record<string, unknown>) => {
        const behavior = mapping(mapping(config.reviews).behavior);
        behavior.path_filters = [...strings(behavior.path_filters), "!apps/api/migrations/**"];
      },
    ],
    [
      "arbitrary positive path filter",
      (config: Record<string, unknown>) => {
        const behavior = mapping(mapping(config.reviews).behavior);
        behavior.path_filters = [...strings(behavior.path_filters), "apps/**"];
      },
    ],
    [
      "V2 root key",
      (config: Record<string, unknown>) => {
        config.knowledge_base = {};
      },
    ],
    [
      "V2 review key",
      (config: Record<string, unknown>) => {
        mapping(config.reviews).path_instructions = [];
      },
    ],
    [
      "long tone",
      (config: Record<string, unknown>) => {
        mapping(config.fun).tone_instructions = "x".repeat(251);
      },
    ],
    [
      "missing guideline file",
      (config: Record<string, unknown>) => {
        mapping(mapping(mapping(config.reviews).behavior).code_guidelines).filePatterns = [
          { files: "docs/missing-coderabbit-guideline.md", applyTo: "**" },
        ];
      },
    ],
  ] as const)("rejects %s", (_, mutate) => {
    const config = mapping(parse(read(".coderabbit.yaml")));
    mutate(config);
    expect(() => validateConfig(JSON.stringify(config))).toThrow();
  });

  it.each([
    ["unknown field", "extra: true", "Body"],
    ["invalid id", "id: bad/id", "Body"],
    ["empty paths on a scoped check", "paths: []", "Body"],
    ["parent path", 'paths: ["../private/**"]', "Body"],
    ["absolute path", 'exclude: ["/private/**"]', "Body"],
    ["invalid mode", "mode: advisory", "Body"],
    ["invalid report", "report: github", "Body"],
    ["empty body", "", "  "],
    ["long body", "", "x".repeat(10001)],
  ])("rejects check documents with %s", (_, extra, body) => {
    const metadata = {
      id: "probe",
      name: "Probe",
      mode: "warning",
      report: "platform",
      ...(extra ? mapping(parse(extra)) : {}),
    };
    const source = `---\n${JSON.stringify(metadata)}\n---\n${body}`;
    expect(() => validateDocuments("pre-merge-checks", [{ file: "probe.md", source }])).toThrow();
  });

  it("rejects omitting paths on a required scoped check id", () => {
    const source =
      "---\nid: dependency-pinning\nname: Probe\nmode: warning\nreport: platform\n---\nBody";
    expect(() =>
      validateDocuments("pre-merge-checks", [{ file: "dependency-pinning.md", source }]),
    ).toThrow();
  });

  it("rejects duplicate YAML keys", () => {
    const source = "---\nid: probe\nid: duplicate\nname: Probe\npaths: ['**']\n---\nBody";
    expect(() => validateDocuments("instructions", [{ file: "probe.md", source }])).toThrow(
      /keys must be unique/,
    );
  });

  it("accepts valid check documents and the inclusive body limit", () => {
    const source = `---\nid: probe\nname: Probe\nmode: warning\nreport: platform\n---\n${"x".repeat(10000)}`;
    validateDocuments("pre-merge-checks", [{ file: "probe.md", source }]);
  });

  it("rejects duplicate document ids within a kind", () => {
    const source = "---\nid: probe\nname: Probe\npaths: ['**']\n---\nBody";
    expect(() =>
      validateDocuments("instructions", [
        { file: "first.md", source },
        { file: "nested/second.md", source },
      ]),
    ).toThrow();
  });
});
