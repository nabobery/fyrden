import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type Docker, IMAGES, prepareImages, tagOf } from "../src/docker-images.ts";

const pin = (tag: string, digit: string) => `${tag}@sha256:${digit.repeat(64)}`;
const NODE = pin("node:24", "a");
const REDIS = pin("redis:7-alpine", "b");
const SAVE = ["save", "--output"];
const CHECK = ["save", "--platform", "linux/amd64"];

let dir: string;
let archive: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "docker-images-"));
  archive = join(dir, "images.tar");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function prepare(options: {
  present?: string[];
  archived?: string[];
  refuse?: (args: readonly string[], calls: string[][]) => boolean;
  refusal?: string;
}) {
  const present = new Set(options.present);
  const calls: string[][] = [];
  const lines: string[] = [];
  if (options.archived) writeFileSync(archive, "cached");
  const docker: Docker = (args) => {
    calls.push([...args]);
    if (options.refuse?.(args, calls))
      return { ok: false, output: options.refusal ?? "429 Too Many Requests\n" };
    if (args[0] === "image") return { ok: present.has(args[2] ?? ""), output: "" };
    if (args[0] === "load") for (const image of options.archived ?? []) present.add(image);
    if (args[0] === "pull") present.add(args.at(-1) ?? "");
    if (args[0] === "save") writeFileSync(archive, args.join(" "));
    return { ok: true, output: "" };
  };
  const result = prepareImages({
    archive,
    images: [NODE, REDIS],
    platform: "linux/amd64",
    docker,
    log: (line) => lines.push(line),
    retryDelaysMs: [0, 0],
  });
  const archived = await result.catch((error: Error) => error);
  const pulled = calls.filter(([command]) => command === "pull").map((args) => args.at(-1));
  return { archived, calls, lines, pulled, warnings: lines.filter((l) => l.startsWith("::")) };
}

describe("prepareImages", () => {
  it("pulls nothing and archives nothing when the archive holds every image", async () => {
    const run = await prepare({ archived: [NODE, REDIS] });
    expect(run).toMatchObject({ archived: false, pulled: [], warnings: [] });
    expect(readFileSync(archive, "utf8")).toBe("cached");
  });

  it("pulls by digest without an archive, and archives by tag once the images are complete", async () => {
    const run = await prepare({});
    expect(run).toMatchObject({ archived: true, pulled: [NODE, REDIS], warnings: [] });
    expect(run.calls.slice(-4)).toEqual([
      ["tag", NODE, "node:24"],
      ["tag", REDIS, "redis:7-alpine"],
      [...CHECK, "--output", archive, "node:24", "redis:7-alpine"],
      [...SAVE, archive, "node:24", "redis:7-alpine"],
    ]);
    expect(readFileSync(archive, "utf8")).not.toContain("--platform");
  });

  it("warns and pulls what an archive turns out to lack", async () => {
    const run = await prepare({ archived: [NODE] });
    expect(run).toMatchObject({ archived: false, pulled: [REDIS] });
    expect(run.warnings).toEqual([`::warning::The cached images lack ${REDIS}`]);
    expect(run.calls.filter(([command]) => command === "tag" || command === "save")).toEqual([]);
    expect(readFileSync(archive, "utf8")).toBe("cached");
  });

  it("warns and pulls every image when the archive does not load", async () => {
    const run = await prepare({
      archived: [NODE, REDIS],
      refuse: ([command]) => command === "load",
    });
    expect(run).toMatchObject({ archived: false, pulled: [NODE, REDIS] });
    expect(run.warnings).toEqual([
      "::warning::The cached images did not load: 429 Too Many Requests",
    ]);
    expect(run.calls.filter(([command]) => command === "tag" || command === "save")).toEqual([]);
    expect(readFileSync(archive, "utf8")).toBe("cached");
  });

  it("retries a refused pull", async () => {
    const pulls = (calls: string[][]) => calls.filter(([command]) => command === "pull").length;
    const run = await prepare({ refuse: ([c], calls) => c === "pull" && pulls(calls) === 1 });
    expect(run).toMatchObject({ archived: true, pulled: [NODE, NODE, REDIS], warnings: [] });
  });

  it("warns naming an image it cannot pull, pulls the rest, and archives nothing", async () => {
    const run = await prepare({ refuse: (args) => args[0] === "pull" && args.at(-1) === NODE });
    expect(run).toMatchObject({ archived: false, pulled: [NODE, NODE, NODE, REDIS] });
    expect(run.warnings).toEqual([`::warning::Could not pull ${NODE}: 429 Too Many Requests`]);
    expect(run.calls.filter(([command]) => command === "tag" || command === "save")).toEqual([]);
    expect(() => readFileSync(archive)).toThrow("ENOENT");
  });

  it("warns naming an image it cannot tag, and archives nothing", async () => {
    const run = await prepare({ refuse: (args) => args[0] === "tag" && args[1] === REDIS });
    expect(run).toMatchObject({ archived: false, pulled: [NODE, REDIS] });
    expect(run.warnings).toEqual([`::warning::Could not tag ${REDIS}: 429 Too Many Requests`]);
    expect(run.calls.filter(([command]) => command === "save")).toEqual([]);
    expect(() => readFileSync(archive)).toThrow("ENOENT");
  });

  it("keeps no archive of an incomplete image, and lets the run go on", async () => {
    const run = await prepare({ refuse: (args) => args.includes("--platform") });
    expect(run.archived).toBe(false);
    expect(run.warnings).toEqual(["::warning::Not caching the images: 429 Too Many Requests"]);
    expect(() => readFileSync(archive)).toThrow("ENOENT");
  });

  it("removes the archive when the save after the check fails", async () => {
    const run = await prepare({
      refuse: (args) => args[0] === "save" && !args.includes("--platform"),
    });
    expect(run.calls.filter(([command]) => command === "save")).toHaveLength(2);
    expect(run.archived).toBe(false);
    expect(run.warnings).toEqual(["::warning::Not caching the images: 429 Too Many Requests"]);
    expect(() => readFileSync(archive)).toThrow("ENOENT");
  });

  it("escapes Docker's output in a retry line", async () => {
    const pulls = (calls: string[][]) => calls.filter(([command]) => command === "pull").length;
    const run = await prepare({
      refuse: ([command], calls) => command === "pull" && pulls(calls) === 1,
      refusal: "denied\n::error::injected\n",
    });
    expect(run.lines).toContain("retrying in 0 s: denied%0A::error::injected");
  });

  it("escapes Docker's output in a warning", async () => {
    const run = await prepare({
      archived: [NODE, REDIS],
      refuse: ([command]) => command === "load",
      refusal: "50% read\r\nunexpected EOF\n",
    });
    expect(run.warnings).toEqual([
      "::warning::The cached images did not load: 50%25 read%0D%0Aunexpected EOF",
    ]);
  });
});

it("loads under plain Node, as CI runs it", () => {
  const script = resolve(import.meta.dirname, "../src/docker-images.ts");
  const { status, stderr } = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(stderr).toBe("usage: docker-images.ts <archive>\n");
  expect(status).toBe(2);
});

describe("the pinned images", () => {
  it("have one tag each, as the archive names them by tag", () => {
    expect(new Set(IMAGES.map(tagOf)).size).toBe(IMAGES.length);
    expect(() => tagOf("node:24")).toThrow("not pinned");
  });

  it.each(["ci.yml", "nightly.yml"])(
    "are prepared after the setup and before every suite that runs them in %s",
    (name) => {
      const path = resolve(import.meta.dirname, "../../../.github/workflows", name);
      const { jobs } = parse(readFileSync(path, "utf8")) as {
        jobs: Record<string, { steps?: { uses?: string; run?: string }[] }>;
      };
      const suites = Object.entries(jobs).flatMap(([id, { steps = [] }]) => {
        const first = steps.findIndex(({ run }) => /test:(runner|corpus)/.test(run ?? ""));
        return first === -1 ? [] : [{ id, before: steps.slice(0, first).map(({ uses }) => uses) }];
      });
      expect(suites.length).toBeGreaterThan(0);
      for (const { id, before } of suites) {
        const setup = before.indexOf("./.github/actions/setup");
        expect(setup, id).toBeGreaterThan(-1);
        expect(before.indexOf("./.github/actions/docker-images"), id).toBeGreaterThan(setup);
      }
    },
  );
});
