//   node tools/ci/src/docker-images.ts <archive>
// Prefetches the runner and corpus suites' pinned images and writes `archived=true|false` to
// $GITHUB_OUTPUT.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { IMAGE_PINS } from "../../../packages/testing/src/ci-corpus/pins.ts";
import { hostArch } from "../runner/binary.ts";
import { JOB_IMAGE, RUNNER_GIT_IMAGE } from "../runner/images.ts";

export const IMAGES: readonly string[] = [
  JOB_IMAGE,
  RUNNER_GIT_IMAGE,
  ...Object.values(IMAGE_PINS),
];

export interface DockerResult {
  readonly ok: boolean;
  readonly output: string;
}
export type Docker = (args: readonly string[]) => DockerResult;

export function tagOf(image: string): string {
  const tag = /^([^@]+:[^@:/]+)@sha256:[0-9a-f]{64}$/.exec(image)?.[1];
  if (!tag) throw new Error(`${image} is not pinned as name:tag@sha256:<digest>`);
  return tag;
}

export interface PrepareOptions {
  readonly archive: string;
  readonly images: readonly string[];
  readonly platform: string;
  readonly docker: Docker;
  readonly log: (line: string) => void;
  readonly retryDelaysMs?: readonly number[];
}

/**
 * Whether a new archive of every image was written, which happens only when there was no archive
 * to load and every pull succeeded. A pull that fails after its retries is a warning, as the suites
 * pull what is missing themselves. So is an image that cannot be tagged for the archive.
 */
export async function prepareImages(options: PrepareOptions): Promise<boolean> {
  const { archive, images, platform, docker, log, retryDelaysMs = [5_000, 15_000] } = options;
  const oneLine = (message: string) =>
    message.trim().replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const warn = (message: string) => log(`::warning::${oneLine(message)}`);
  const missing = () => images.filter((image) => !docker(["image", "inspect", image]).ok);

  const cached = existsSync(archive);
  if (cached) {
    const loaded = docker(["load", "--input", archive]);
    const absent = missing();
    if (!loaded.ok) warn(`The cached images did not load: ${loaded.output}`);
    else if (absent.length) warn(`The cached images lack ${absent.join(", ")}`);
    else log(`loaded ${images.length} images from the cache`);
  }

  const pulls = missing();
  let complete = true;
  for (const image of pulls) {
    log(`pulling ${image}`);
    let pulled = docker(["pull", "--quiet", image]);
    for (const delay of retryDelaysMs) {
      if (pulled.ok) break;
      log(`retrying in ${delay / 1000} s: ${oneLine(pulled.output)}`);
      await sleep(delay);
      pulled = docker(["pull", "--quiet", image]);
    }
    if (!pulled.ok) {
      complete = false;
      warn(`Could not pull ${image}: ${pulled.output}`);
    }
  }
  if (!pulls.length || cached || !complete) return false;

  // Docker saves an image named by digest without its name, and the loaded copy then answers to
  // neither name nor digest. Saved by tag, it answers to both (measured on 2026-12-17).
  for (const image of images) {
    const tagged = docker(["tag", image, tagOf(image)]);
    if (!tagged.ok) {
      warn(`Could not tag ${image}: ${tagged.output}`);
      return false;
    }
  }
  const tags = images.map(tagOf);
  // Docker before 29.9.0 can skip layers of a pulled image that another one already has, and a
  // plain save then leaves them out and succeeds. With a platform named, the save fails
  // (https://github.com/moby/moby/pull/53615). That archive is no use: it has lost the index
  // digests the pins name.
  const checked = docker(["save", "--platform", platform, "--output", archive, ...tags]);
  const saved = checked.ok ? docker(["save", "--output", archive, ...tags]) : checked;
  if (!saved.ok) {
    rmSync(archive, { force: true });
    warn(`Not caching the images: ${saved.output}`);
  }
  return saved.ok;
}

if (import.meta.main) {
  const [archive] = process.argv.slice(2);
  if (!archive) {
    console.error("usage: docker-images.ts <archive>");
    process.exit(2);
  }
  mkdirSync(dirname(archive), { recursive: true });
  const archived = await prepareImages({
    archive,
    images: IMAGES,
    platform: `linux/${hostArch()}`,
    docker: (args) => {
      const { status, stdout, stderr, error } = spawnSync("docker", args, { encoding: "utf8" });
      return { ok: status === 0, output: error ? error.message : `${stdout}${stderr}` };
    },
    log: (line) => console.log(line),
  });
  const output = process.env.GITHUB_OUTPUT;
  if (output) appendFileSync(output, `archived=${archived}\n`);
}
