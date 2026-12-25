/** A captured frame: its file and when it was drawn, in milliseconds on the browser's clock. */
export interface Frame {
  readonly file: string;
  readonly at: number;
}

/** A stretch of the recording left out of the video: waiting on the stack, not the story. */
export interface Cut {
  readonly from: number;
  readonly to: number;
}

export function videoTime(t: number, start: number, cuts: readonly Cut[]): number {
  let removed = 0;
  for (const { from, to } of cuts) {
    const a = Math.max(from, start);
    const b = Math.min(to, t);
    if (b > a) removed += b - a;
  }
  return Math.max(0, t - start - removed);
}

/**
 * An ffmpeg concat-demuxer list showing `frames` from `start` to `end` with `cuts` left out:
 * each frame shown until the next one is drawn (a screencast sends a frame only when the page
 * changes), the one drawn last before `start`, else the first, opening the video. Durations in seconds, on a
 * 25 fps grid: the image demuxer gives every file at least 1/25 s, so a shorter frame would
 * stretch the video (measured with ffmpeg 9.0.1).
 */
const FRAME_MS = 40;
const onGrid = (ms: number) => Math.round(ms / FRAME_MS) * FRAME_MS;

export function concatList(
  frames: readonly Frame[],
  start: number,
  end: number,
  cuts: readonly Cut[],
): string {
  const sorted = frames.toSorted((a, b) => a.at - b.at);
  const opening = sorted.findLastIndex((f) => f.at <= start);
  const shown = sorted.slice(Math.max(0, opening)).filter((f) => f.at < end);
  const lines: string[] = [];
  let last: Frame | undefined;
  shown.forEach((frame, i) => {
    const from = i === 0 ? 0 : onGrid(videoTime(frame.at, start, cuts));
    const to = onGrid(videoTime(shown[i + 1]?.at ?? end, start, cuts));
    if (to - from <= 0) return;
    lines.push(
      `file '${frame.file.replaceAll("'", "'\\''")}'`,
      `duration ${((to - from) / 1000).toFixed(3)}`,
    );
    last = frame;
  });
  if (last === undefined) throw new Error("no frame falls inside the video");
  // The demuxer ignores the last entry's duration, and lasts a bare closing entry as long as
  // the gap before it (measured with ffmpeg 9.0.1): a one-frame entry, then the bare one, ends
  // the video on time.
  const closing = `file '${last.file.replaceAll("'", "'\\''")}'`;
  lines.push(closing, `duration ${(FRAME_MS / 1000).toFixed(3)}`, closing);
  return `ffconcat version 1.0\n${lines.join("\n")}\n`;
}
