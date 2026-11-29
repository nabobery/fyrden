import type { OutputOf } from "@fyrden/sdk";

type LogRow = OutputOf<"actions.runs.jobs.logs.read">["rows"][number];

/**
 * A job log's rows as text, from its pages' rows in order: each row once, split rows joined.
 * Throws when a row is missing, omitted, out of order, or left unfinished, so a check that some
 * text never appears cannot pass on a partial log.
 */
export function joinLogRows(rows: readonly LogRow[]): string[] {
  const text: string[] = [];
  let open = false;
  for (const row of rows) {
    if (!("c" in row)) throw new Error(`log row ${row.i} was omitted`);
    const piece = "o" in row ? row : undefined;
    const continuing = open && row.i === text.length - 1;
    if (open && !continuing) throw new Error(`log row ${text.length - 1} is unfinished`);
    if (continuing) {
      if (piece?.o !== text[row.i]?.length)
        throw new Error(`log row ${row.i} continues at the wrong offset`);
      text[row.i] += row.c;
    } else {
      if (row.i !== text.length) throw new Error(`log row ${row.i} follows row ${text.length - 1}`);
      if (piece && piece.o !== 0) throw new Error(`log row ${row.i} starts mid-row`);
      text.push(row.c);
    }
    open = piece !== undefined && !piece.end;
  }
  if (open) throw new Error(`log row ${text.length - 1} is unfinished`);
  return text;
}
