/** What an import writes for one repository, counted before the estimate. */
export interface RowCounts {
  /** Entity lines across the repository's JSONL files. */
  entityLines: number;
  /** Labels and assignees an issue or pull links to. */
  subjectLinks: number;
  /** Release assets. */
  assets: number;
  /** Objects the bundle's pack declares. */
  packObjects: number;
}

/**
 * Estimates the storage rows an import writes for one repository: one per
 * entity line, subject link, asset and pack object. The formula is a proposed
 * upper-bound stand-in until an importer measures its real writes.
 */
export const estimateRowsWritten = (counts: RowCounts): number => {
  let rows = 0;
  for (const [name, value] of Object.entries(counts)) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`${name} must be a non-negative safe integer`);
    rows += value;
  }
  if (!Number.isSafeInteger(rows)) throw new RangeError("rows written exceed the safe range");
  return rows;
};
