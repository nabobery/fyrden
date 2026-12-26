import { copyFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { spawnOwned } from "../../ci/e2e/wrangler-dev.js";

/** The programs the pipeline runs besides Node; `pnpm demo:assets` checks each first. */
export const PROGRAMS = {
  ffmpeg: ["-version"],
  ffprobe: ["-version"],
  img2webp: ["-version"],
  vhs: ["--version"],
} as const;

const RUN_DEADLINE_MS = 10 * 60 * 1000;

/**
 * `command`'s output once it exits 0. It runs in a process group of its own, which is ended
 * if it outlasts `deadlineMs` or the test run ends first, so no encoder or VHS is left behind.
 */
export async function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; deadlineMs?: number } = {},
): Promise<string> {
  const { child, stop } = spawnOwned(command, args, {
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    env: options.env ?? process.env,
  });
  let output = "";
  child.stdout?.on("data", (d: Buffer) => {
    output += d;
  });
  child.stderr?.on("data", (d: Buffer) => {
    output += d;
  });
  let deadline: NodeJS.Timeout | undefined;
  try {
    return await new Promise<string>((done, fail) => {
      deadline = setTimeout(() => {
        fail(new Error(`${command} ran past ${options.deadlineMs ?? RUN_DEADLINE_MS} ms`));
      }, options.deadlineMs ?? RUN_DEADLINE_MS);
      child.on("error", (error) =>
        fail(new Error(`${command} did not start (is it installed?): ${error.message}`)),
      );
      child.on("close", (code) =>
        code === 0
          ? done(output)
          : fail(new Error(`${command} ${args.join(" ")} exited ${code}:\n${output.slice(-4000)}`)),
      );
    });
  } finally {
    clearTimeout(deadline);
    await stop();
  }
}

export async function checkPrograms(): Promise<void> {
  const missing: string[] = [];
  for (const [program, args] of Object.entries(PROGRAMS))
    await run(program, args).catch(() => missing.push(program));
  if (missing.length > 0)
    throw new Error(
      `pnpm demo:assets needs ${missing.join(", ")} on PATH (tools/demo/README.md says how to install them)`,
    );
}

/**
 * A screenshot recompressed losslessly at libpng's highest effort, its metadata dropped: the
 * same pixels in fewer bytes.
 */
export function compressPng(png: Buffer): Promise<Buffer> {
  return sharp(png)
    .png({ compressionLevel: 9, adaptiveFiltering: true, effort: 10, palette: false })
    .toBuffer();
}

export async function encodeMp4(
  lists: readonly string[],
  filter: string,
  out: string,
): Promise<void> {
  await run("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    ...lists.flatMap((list) => ["-f", "concat", "-safe", "0", "-i", list]),
    "-filter_complex",
    filter,
    "-map",
    "[v]",
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    out,
  ]);
}

export async function encodeGif(
  video: string,
  out: string,
  width: number,
  fps: number,
): Promise<void> {
  await run("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    video,
    "-filter_complex",
    `fps=${fps},scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff:max_colors=256[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
    "-loop",
    "0",
    out,
  ]);
}

export async function encodeWebp(
  video: string,
  out: string,
  width: number,
  fps: number,
  scratch: string,
): Promise<void> {
  await run("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    video,
    "-vf",
    `fps=${fps},scale=${width}:-2:flags=lanczos`,
    join(scratch, "webp-%05d.png"),
  ]);
  const frames = (await readdir(scratch)).filter((f) => f.startsWith("webp-")).sort();
  const delay = String(Math.round(1000 / fps));
  const args = ["-loop", "0", "-lossy", "-q", "72", "-m", "4", "-d", delay];
  // img2webp splits its argument file at whitespace: names relative to `scratch`, none with a space.
  await writeFile(
    join(scratch, "webp-args.txt"),
    [...args, ...frames, "-o", "out.webp"].join("\n"),
  );
  await run("img2webp", ["webp-args.txt"], { cwd: scratch });
  await copyFile(join(scratch, "out.webp"), out);
}

export interface MediaFacts {
  readonly width: number;
  readonly height: number;
  readonly seconds: number;
}

export async function probe(file: string): Promise<MediaFacts> {
  const out = await run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height:format=duration",
    "-of",
    "json",
    file,
  ]);
  const facts = JSON.parse(out) as {
    streams: { width: number; height: number }[];
    format: { duration?: string };
  };
  const [stream] = facts.streams;
  if (!stream) throw new Error(`${file} has no video stream`);
  return {
    width: stream.width,
    height: stream.height,
    seconds: Number(facts.format.duration ?? 0),
  };
}
