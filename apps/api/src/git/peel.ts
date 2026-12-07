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
export function peelOid(reader: PeelReader, oid: Oid): Promise<Oid | undefined> {
  return peelThrough(reader, oid, new Map());
}

/** A tag's peeled value, and how many tags its chain reads from it (unpeelable: no target). */
interface Peeled {
  readonly target: Oid | undefined;
  readonly tagsRead: number;
}

/**
 * {@link peelOid}, reading each tag once across calls that share `known`:
 * refs whose chains meet reuse the tail already read, and a reused tail
 * still counts toward {@link MAX_TAG_CHAIN} from where it is reached.
 */
async function peelThrough(
  reader: PeelReader,
  oid: Oid,
  known: Map<string, Peeled>,
): Promise<Oid | undefined> {
  const start = known.get(oidToHex(oid));
  if (start) return start.target;
  const header = await reader.readHeader(oid);
  if (header?.type !== "tag") return undefined;
  const chain: string[] = [];
  let current = oid;
  let target: Oid | undefined;
  let tagsRead = 0;
  for (let depth = 0; depth < MAX_TAG_CHAIN; depth++) {
    const hex = oidToHex(current);
    const tail = depth > 0 ? known.get(hex) : undefined;
    if (tail) {
      if (tail.target !== undefined && depth + tail.tagsRead <= MAX_TAG_CHAIN) {
        target = tail.target;
        tagsRead = tail.tagsRead;
      }
      break;
    }
    chain.push(hex);
    const object = await reader.readObject(current);
    if (object?.type !== "tag") break;
    let tag: ReturnType<typeof parseTag>["value"];
    try {
      tag = parseTag(object.bytes).value;
    } catch (error) {
      if (error instanceof GitObjectError) break;
      throw error;
    }
    if (tag.type !== "tag") {
      target = tag.object;
      break;
    }
    current = tag.object;
  }
  chain.forEach((hex, i) => {
    known.set(
      hex,
      target === undefined
        ? { target: undefined, tagsRead: 0 }
        : { target, tagsRead: tagsRead + chain.length - i },
    );
  });
  return target;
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
    const tags = new Map<string, Peeled>();
    for (const oid of unknown) {
      const target = await peelThrough(reader, oid, tags);
      if (target) peeled.set(oidToHex(oid), target);
    }
  } finally {
    opened.close();
  }
  return peeled;
}
