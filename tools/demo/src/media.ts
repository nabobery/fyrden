import { spawn } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";

/** The programs the pipeline runs besides Node; `pnpm demo:assets` checks each first. */
export const PROGRAMS = {
  ffmpeg: ["-version"],
  img2webp: ["-version"],
  vhs: ["--version"],
} as const;

export async function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => {
      output += d;
    });
    child.stderr.on("data", (d: Buffer) => {
      output += d;
    });
    child.on("error", (error) =>
      fail(new Error(`${command} did not start (is it installed?): ${error.message}`)),
    );
    child.on("close", (code) =>
      code === 0
        ? done(output)
        : fail(new Error(`${command} ${args.join(" ")} exited ${code}:\n${output.slice(-4000)}`)),
    );
  });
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
  await writeFile(join(scratch, "webp-args.txt"), [...args, ...frames, "-o", out].join("\n"));
  await run("img2webp", [join(scratch, "webp-args.txt")], { cwd: scratch });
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
