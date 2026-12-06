import { concatBytes } from "../../src/object/bytes.js";
import type { PackSink } from "../../src/pack-write/pack-builder.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { hex, MiB } from "../../testing/git-oracle.js";
import { createNodeZlib } from "../../testing/node-zlib.js";
import { parseBytes } from "../pack/parse-helpers.js";

export const zlib = createNodeZlib();
export const budget = () => createMemoryBudget(512 * MiB);

/** A sink that keeps every chunk it is given (copied, as a real writer must). */
export function memorySink(): PackSink & { bytes(): Uint8Array; chunks: Uint8Array[] } {
  const chunks: Uint8Array[] = [];
  return {
    chunks,
    async write(chunk) {
      chunks.push(new Uint8Array(chunk));
    },
    bytes: () => concatBytes(chunks),
  };
}

export async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of stream) parts.push(new Uint8Array(chunk));
  return concatBytes(parts);
}

export interface ParsedObjects {
  /** In pack order. */
  readonly objects: {
    oid: Uint8Array;
    type: "commit" | "tree" | "blob" | "tag";
    data: Uint8Array;
  }[];
  readonly byOid: Map<string, { type: "commit" | "tree" | "blob" | "tag"; data: Uint8Array }>;
}

/** Every object of a pack, through the engine's parser; a thin pack's bases come from `bases`. */
export async function objectsOf(
  pack: Uint8Array,
  bases?: ParsedObjects["byOid"],
): Promise<ParsedObjects> {
  const { pack: parsed, objects } = await parseBytes(
    pack,
    bases ? { externalBase: async (oid) => bases.get(hex(oid)) } : {},
  );
  const list: ParsedObjects["objects"] = [];
  for (let i = 0; i < parsed.entries.count; i++) {
    const oid = parsed.entries.oid(i);
    const found = objects.get(hex(oid)) as { type: string; data: Uint8Array };
    list.push({ oid, type: found.type as "blob", data: found.data });
  }
  parsed.release();
  const byOid = new Map(list.map((o) => [hex(o.oid), { type: o.type, data: o.data }]));
  return { objects: list, byOid };
}
