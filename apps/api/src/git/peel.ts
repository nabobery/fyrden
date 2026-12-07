import { MAX_REFS } from "@fyrden/adapters-cloudflare/git";
import { GitObjectError, type Oid, oidToHex, parseTag } from "@fyrden/git-core";

export interface PeelReader {
  readHeader(oid: Oid): Promise<{ readonly type: string } | undefined>;
  readObject(oid: Oid): Promise<{ readonly type: string; readonly bytes: Uint8Array } | undefined>;
}

/**
 * Longest tag-to-tag chain followed. Proposed; git has no limit, but a chain
 * cannot loop (each tag names its target by hash), so this only bounds work.
 */
export const MAX_TAG_CHAIN = 64;

/**
 * Object reads (headers and objects) an ls-refs response may make to peel:
 * two for each ref a repository at its ref limit holds (an annotated tag's
 * header and body), and one deepest chain. Proposed.
 */
export const PEEL_READ_BUDGET = 2 * MAX_REFS + MAX_TAG_CHAIN + 1;

export class PeelBudgetExceeded extends Error {
  constructor(readonly budget: number) {
    super(`peeling needs more than ${budget} object reads`);
    this.name = "PeelBudgetExceeded";
  }
}

function budgeted(reader: PeelReader, budget: number): PeelReader {
  let reads = 0;
  const spend = () => {
    if (reads >= budget) throw new PeelBudgetExceeded(budget);
    reads++;
  };
  return {
    readHeader: (oid) => {
      spend();
      return reader.readHeader(oid);
    },
    readObject: (oid) => {
      spend();
      return reader.readObject(oid);
    },
  };
}

/**
 * What `oid` peels to, as git's `peel_object` (object.c) decides it: an
 * annotated tag peels to the first object in its chain that a tag declares
 * as not a tag; anything else, a missing object, a broken chain or a tag
 * that does not parse, has no peeled value.
 */
export async function peelOid(reader: PeelReader, oid: Oid): Promise<Oid | undefined> {
  const header = await reader.readHeader(oid);
  if (header?.type !== "tag") return undefined;
  let current = oid;
  for (let depth = 0; depth < MAX_TAG_CHAIN; depth++) {
    const object = await reader.readObject(current);
    if (object?.type !== "tag") return undefined;
    let tag: ReturnType<typeof parseTag>["value"];
    try {
      tag = parseTag(object.bytes).value;
    } catch (error) {
      if (error instanceof GitObjectError) return undefined;
      throw error;
    }
    if (tag.type !== "tag") return tag.object;
    current = tag.object;
  }
  return undefined;
}

/**
 * Peeled values for `oids`, keyed by hex; only annotated tags appear.
 * `isCommit` answers from the commit graph, so refs at known commits (almost
 * all of them) never open the reader. `openReader` is called at most once,
 * and only when some oid is not a known commit. Throws
 * {@link PeelBudgetExceeded} rather than read more than `maxReads` objects.
 */
export async function peelAll(
  oids: readonly Oid[],
  isCommit: (oids: readonly Oid[]) => boolean[],
  openReader: () => Promise<{ reader: PeelReader; close(): void } | undefined>,
  maxReads: number,
): Promise<Map<string, Oid>> {
  const peeled = new Map<string, Oid>();
  const unique = [...new Map(oids.map((oid) => [oidToHex(oid), oid])).values()];
  const known = isCommit(unique);
  const unknown = unique.filter((_, i) => !known[i]);
  if (unknown.length === 0) return peeled;
  const opened = await openReader();
  if (!opened) return peeled;
  const reader = budgeted(opened.reader, maxReads);
  try {
    for (const oid of unknown) {
      const target = await peelOid(reader, oid);
      if (target) peeled.set(oidToHex(oid), target);
    }
  } finally {
    opened.close();
  }
  return peeled;
}
