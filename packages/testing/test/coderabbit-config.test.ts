import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const kinds = ["instructions", "pre-merge-checks"] as const;
type Kind = (typeof kinds)[number];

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

function validateConfig(source: string) {
  const config = mapping(parse(source));
  onlyKeys(config, ["version", "language", "inheritance", "reviews", "fun"]);
  expect(config.version).toBe(3);
  expect(config.inheritance).toBe(false);
  const reviews = mapping(config.reviews);
  onlyKeys(reviews, ["behavior", "auto_review", "output", "tools"]);
  const behavior = mapping(reviews.behavior);
  const filters = strings(behavior.path_filters);
  expect(filters.length).toBeGreaterThan(0);
  for (const filter of filters) {
    expect(filter.startsWith("!"), filter).toBe(true);
    relativePattern(filter);
  }
  boundedText(behavior.merge_risk_instructions, 3000);
  boundedText(behavior.security_risk_instructions, 3000);
  boundedText(mapping(config.fun).tone_instructions, 250);
  const guidelines = mapping(behavior.code_guidelines);
  expect(guidelines.enabled).toBe(true);
  expect(Array.isArray(guidelines.filePatterns)).toBe(true);
  const entries = guidelines.filePatterns as unknown[];
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    const guideline = mapping(entry);
    onlyKeys(guideline, ["files", "applyTo"]);
    boundedText(guideline.files, 1000);
    boundedText(guideline.applyTo, 1000);
    for (const file of guideline.files.split(",").map((file) => file.trim())) {
      relativePattern(file);
      if (!/[*!?{}[\]]/.test(file)) {
        expect(existsSync(resolve(root, file)), file).toBe(true);
        expect(statSync(resolve(root, file)).isFile(), file).toBe(true);
      }
    }
  }
}

interface Document {
  file: string;
  source: string;
}

function validateDocuments(kind: Kind, documents: Document[]) {
  expect(documents.length).toBeGreaterThan(0);
  const ids = new Set<string>();
  for (const { file, source } of documents) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(source);
    if (!match) throw new Error(`${file}: missing YAML front matter`);
    const metadata = mapping(parse(match[1] as string));
    const isCheck = kind === "pre-merge-checks";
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
    if (!isCheck) expect(metadata.paths, file).toBeDefined();
    for (const key of ["paths", "exclude"]) {
      if (metadata[key] !== undefined) {
        for (const pattern of strings(metadata[key])) relativePattern(pattern);
      }
    }
    if (metadata.enabled !== undefined) expect(typeof metadata.enabled).toBe("boolean");
    if (isCheck) {
      expect(["off", "warning", "error"]).toContain(metadata.mode);
      expect(["platform", "coderabbit"]).toContain(metadata.report);
    }
    boundedText(match[2], isCheck ? 10000 : 20000);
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

describe("CodeRabbit V3 configuration", () => {
  it("keeps the repository policy valid without network access", () => {
    validateConfig(read(".coderabbit.yaml"));
  });

  it.each(kinds)("validates every %s document, including nested files", (kind) => {
    validateDocuments(kind, documentsIn(kind));
  });

  it("starts every custom check as a warning on the platform", () => {
    for (const { source } of documentsIn("pre-merge-checks")) {
      const metadata = mapping(parse(source.split("---")[1] as string));
      expect(metadata).toMatchObject({ mode: "warning", report: "platform" });
    }
  });

  it.each([
    [
      "positive path filter",
      (config: Record<string, unknown>) => {
        mapping(mapping(config.reviews).behavior).path_filters = ["apps/**"];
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
  ] as const)("rejects a %s", (_, mutate) => {
    const config = mapping(parse(read(".coderabbit.yaml")));
    mutate(config);
    expect(() => validateConfig(JSON.stringify(config))).toThrow();
  });

  it.each([
    ["unknown field", "extra: true", "Body"],
    ["invalid id", "id: bad/id", "Body"],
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
