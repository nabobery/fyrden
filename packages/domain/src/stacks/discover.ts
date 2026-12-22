import type { PullRequestRow } from "../pulls/pull.js";

/** Open pull requests one stack may have. Proposed: not measured on a deployment. */
export const MAX_STACK_SIZE = 50;

export type StackPull = Pick<
  PullRequestRow,
  "number" | "state" | "draft" | "baseRef" | "headRef" | "headRepoId" | "headSha" | "headRefDeleted"
>;

export interface StackLayer {
  readonly number: number;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly draft: boolean;
}

/** A linear chain of open same-repository pull requests, each based on the head branch of the one below. */
export interface Stack {
  /** The branch the bottom layer targets. */
  readonly trunk: string;
  /** Bottom first. */
  readonly layers: readonly StackLayer[];
}

export type StackBrokenLinkReason = "parent_head_deleted" | "parent_closed" | "parent_merged";

export type StackDiagnostic =
  | { readonly kind: "cycle"; readonly pulls: readonly number[] }
  | { readonly kind: "fan_out"; readonly pull: number; readonly children: readonly number[] }
  | { readonly kind: "fork_layer"; readonly pull: number; readonly parent: number }
  | { readonly kind: "duplicate_head"; readonly headRef: string; readonly pulls: readonly number[] }
  | {
      readonly kind: "broken_link";
      readonly pull: number;
      readonly parent: number;
      readonly reason: StackBrokenLinkReason;
    }
  | { readonly kind: "too_large"; readonly size: number; readonly max: number };

/** Linked pull requests that do not form a valid linear stack, with every reason found. */
export interface RejectedStack {
  /** Ascending. */
  readonly pulls: readonly number[];
  readonly diagnostics: readonly StackDiagnostic[];
}

export interface StackDiscovery {
  /** Ordered by bottom layer number. */
  readonly stacks: readonly Stack[];
  /** Ordered by lowest pull number. */
  readonly rejected: readonly RejectedStack[];
}

export type StackResolution =
  | { readonly kind: "stack"; readonly stack: Stack; readonly position: number }
  | { readonly kind: "rejected"; readonly rejected: RejectedStack }
  | { readonly kind: "standalone" }
  | { readonly kind: "not_open" }
  | { readonly kind: "not_found" };

const DIAGNOSTIC_ORDER: readonly StackDiagnostic["kind"][] = [
  "cycle",
  "duplicate_head",
  "fan_out",
  "fork_layer",
  "broken_link",
  "too_large",
];

const ascending = (a: number, b: number) => a - b;

function append<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function anchorOf(diagnostic: StackDiagnostic): number {
  switch (diagnostic.kind) {
    case "cycle":
    case "duplicate_head":
      return diagnostic.pulls[0] ?? 0;
    case "too_large":
      return 0;
    default:
      return diagnostic.pull;
  }
}

function compareDiagnostics(a: StackDiagnostic, b: StackDiagnostic): number {
  return (
    DIAGNOSTIC_ORDER.indexOf(a.kind) - DIAGNOSTIC_ORDER.indexOf(b.kind) || anchorOf(a) - anchorOf(b)
  );
}

class DisjointSets {
  readonly #parent = new Map<number, number>();

  find(n: number): number {
    let root = n;
    for (let up = this.#parent.get(root); up !== undefined && up !== root; ) {
      root = up;
      up = this.#parent.get(root);
    }
    for (let at = n; at !== root; ) {
      const up = this.#parent.get(at) ?? root;
      this.#parent.set(at, root);
      at = up;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.#parent.set(Math.max(ra, rb), Math.min(ra, rb));
  }
}

function cyclesOf(nodes: readonly number[], edges: ReadonlyMap<number, readonly number[]>) {
  const found: number[][] = [];
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  let counter = 0;
  const visit = (node: number) => {
    index.set(node, counter);
    low.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
  };
  for (const start of nodes) {
    if (index.has(start)) continue;
    visit(start);
    const frames = [{ node: start, next: 0 }];
    while (frames.length > 0) {
      const frame = frames[frames.length - 1] as { node: number; next: number };
      const targets = edges.get(frame.node) ?? [];
      const target = targets[frame.next];
      if (target !== undefined) {
        frame.next++;
        if (!index.has(target)) {
          visit(target);
          frames.push({ node: target, next: 0 });
        } else if (onStack.has(target))
          low.set(frame.node, Math.min(low.get(frame.node) ?? 0, index.get(target) ?? 0));
        continue;
      }
      frames.pop();
      const caller = frames[frames.length - 1];
      if (caller !== undefined)
        low.set(caller.node, Math.min(low.get(caller.node) ?? 0, low.get(frame.node) ?? 0));
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const component: number[] = [];
      for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
        onStack.delete(member);
        component.push(member);
        if (member === frame.node) break;
      }
      if (component.length > 1 || targets.includes(frame.node))
        found.push(component.sort(ascending));
    }
  }
  return found;
}

export function discoverStacks(pulls: readonly StackPull[]): StackDiscovery {
  const sorted = [...pulls].sort((a, b) => a.number - b.number);
  for (let i = 1; i < sorted.length; i++)
    if (sorted[i]?.number === sorted[i - 1]?.number)
      throw new RangeError(`pull request ${sorted[i]?.number} is listed twice`);

  const local = sorted.filter((p) => p.state === "open" && p.headRepoId === null);
  const forks = sorted.filter((p) => p.state === "open" && p.headRepoId !== null);
  const openByHead = new Map<string, StackPull[]>();
  for (const p of local) append(openByHead, p.headRef, p);
  const latestClosedByHead = new Map<string, StackPull>();
  for (const p of sorted)
    if (p.state !== "open" && p.headRepoId === null) latestClosedByHead.set(p.headRef, p);

  const sets = new DisjointSets();
  const parents = new Map<number, number[]>();
  const children = new Map<number, number[]>();
  const diagnostics: StackDiagnostic[] = [];
  const duplicateHeads = new Set<string>();

  for (const p of local) {
    sets.find(p.number);
    const above = openByHead.get(p.baseRef) ?? [];
    parents.set(
      p.number,
      above.map((q) => q.number),
    );
    for (const q of above) {
      sets.union(p.number, q.number);
      append(children, q.number, p.number);
    }
    const [only, ...others] = above;
    if (only === undefined) {
      const gone = latestClosedByHead.get(p.baseRef);
      if (gone?.headRefDeleted)
        diagnostics.push({
          kind: "broken_link",
          pull: p.number,
          parent: gone.number,
          reason: gone.state === "merged" ? "parent_merged" : "parent_closed",
        });
    } else if (others.length > 0) {
      if (!duplicateHeads.has(p.baseRef)) {
        duplicateHeads.add(p.baseRef);
        diagnostics.push({
          kind: "duplicate_head",
          headRef: p.baseRef,
          pulls: above.map((q) => q.number),
        });
      }
    } else if (only.headRefDeleted && only.number !== p.number)
      diagnostics.push({
        kind: "broken_link",
        pull: p.number,
        parent: only.number,
        reason: "parent_head_deleted",
      });
  }
  for (const f of forks) {
    sets.find(f.number);
    for (const q of openByHead.get(f.baseRef) ?? []) {
      sets.union(f.number, q.number);
      diagnostics.push({ kind: "fork_layer", pull: f.number, parent: q.number });
    }
  }
  for (const [pull, below] of children)
    if (below.length > 1) diagnostics.push({ kind: "fan_out", pull, children: below });
  for (const cycle of cyclesOf(
    local.map((p) => p.number),
    parents,
  ))
    diagnostics.push({ kind: "cycle", pulls: cycle });

  const members = new Map<number, number[]>();
  for (const p of [...local, ...forks]) {
    append(members, sets.find(p.number), p.number);
  }
  const diagnosticsOf = new Map<number, StackDiagnostic[]>();
  for (const diagnostic of diagnostics) {
    append(diagnosticsOf, sets.find(anchorOf(diagnostic)), diagnostic);
  }

  const byNumber = new Map(local.map((p) => [p.number, p]));
  const stacks: Stack[] = [];
  const rejected: RejectedStack[] = [];
  for (const [root, numbers] of [...members].sort(([a], [b]) => a - b)) {
    const found = diagnosticsOf.get(root) ?? [];
    if (numbers.length > MAX_STACK_SIZE)
      found.push({ kind: "too_large", size: numbers.length, max: MAX_STACK_SIZE });
    if (found.length > 0) {
      rejected.push({
        pulls: numbers.sort(ascending),
        diagnostics: found.sort(compareDiagnostics),
      });
      continue;
    }
    if (numbers.length === 1) continue;
    const layers: StackLayer[] = [];
    let at = byNumber.get(numbers.find((n) => parents.get(n)?.length === 0) ?? 0);
    while (at !== undefined) {
      layers.push({
        number: at.number,
        baseRef: at.baseRef,
        headRef: at.headRef,
        headSha: at.headSha,
        draft: at.draft,
      });
      at = byNumber.get(children.get(at.number)?.[0] ?? 0);
    }
    stacks.push({ trunk: layers[0]?.baseRef ?? "", layers });
  }
  return { stacks, rejected };
}

export function resolveStackForPull(pulls: readonly StackPull[], number: number): StackResolution {
  const pull = pulls.find((p) => p.number === number);
  if (pull === undefined) return { kind: "not_found" };
  if (pull.state !== "open") return { kind: "not_open" };
  const { stacks, rejected } = discoverStacks(pulls);
  for (const stack of stacks) {
    const position = stack.layers.findIndex((l) => l.number === number);
    if (position !== -1) return { kind: "stack", stack, position };
  }
  const found = rejected.find((r) => r.pulls.includes(number));
  return found === undefined ? { kind: "standalone" } : { kind: "rejected", rejected: found };
}
