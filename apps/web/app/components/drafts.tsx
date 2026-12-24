import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Text written into a page's forms and not sent yet, by what it is for. A
 * form that remounts (a review thread moving between the diff and the list,
 * or drawn again as the diff scrolls) finds its text here again.
 */
export class DraftStore {
  readonly #text = new Map<string, string>();
  readonly #revisions = new Map<string, number>();
  readonly #listeners = new Set<() => void>();

  get(key: string): string {
    return this.#text.get(key) ?? "";
  }

  /** How many times `key` was written: a text written again reads as another revision. */
  revision(key: string): number {
    return this.#revisions.get(key) ?? 0;
  }

  under(prefix: string): [string, string][] {
    return [...this.#text].filter(([key]) => key.startsWith(prefix));
  }

  set(key: string, text: string): void {
    this.#revisions.set(key, this.revision(key) + 1);
    if (text) this.#text.set(key, text);
    else this.#text.delete(key);
    for (const listener of this.#listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
}

const DraftsContext = createContext<{
  scope: string;
  store: DraftStore;
  viewer: string | null;
} | null>(null);

export interface ViewerDrafts {
  readonly viewer: string | null;
  readonly store: DraftStore;
}

/**
 * The drafts for `viewer`: `held` while it is theirs, else new ones (the
 * account changed, in another tab: what the other one wrote goes).
 */
export function draftsFor(held: ViewerDrafts | undefined, viewer: string | null): ViewerDrafts {
  return held?.viewer === viewer ? held : { viewer, store: new DraftStore() };
}

/**
 * Keeps the drafts of the forms under it, by `page` (a pull request) and by
 * who writes them: neither a draft nor the answer to sending one is shown
 * to another account signed in later.
 */
export function Drafts({
  viewer,
  page,
  children,
}: {
  viewer: string | null;
  page: string;
  children: ReactNode;
}) {
  const [held, setHeld] = useState(() => draftsFor(undefined, viewer));
  const drafts = draftsFor(held, viewer);
  if (drafts !== held) setHeld(drafts);
  const { store } = drafts;
  // The viewer is in the keys too: the fetchers sending drafts are the router's, not these.
  const scope = `${page}#${viewer ?? ""}`;
  const value = useMemo(() => ({ scope, store, viewer }), [scope, store, viewer]);
  return <DraftsContext.Provider value={value}>{children}</DraftsContext.Provider>;
}

/**
 * The viewer the forms under `Drafts` were made for, sent with each: the
 * action sends nothing once another account has signed in (another tab).
 */
export function ViewerField() {
  const drafts = useContext(DraftsContext);
  return <input type="hidden" name="viewer" value={drafts?.viewer ?? ""} />;
}

function useDrafts(): { scope: string; store: DraftStore } {
  const drafts = useContext(DraftsContext);
  if (!drafts) throw new Error("A draft needs a Drafts above it.");
  return drafts;
}

/**
 * `key` within the drafts' scope: for a draft, and for the fetcher sending
 * it (whose answer then also outlives a remount).
 */
export function useScopedKey(key: string): string {
  return `${useDrafts().scope}:${key}`;
}

/** The draft kept under `key`, and a way to change it ("" drops it). */
export function useDraft(key: string): [string, (text: string) => void] {
  const { scope, store } = useDrafts();
  const scoped = `${scope}:${key}`;
  const read = () => store.get(scoped);
  const text = useSyncExternalStore(store.subscribe, read, read);
  const write = useCallback((next: string) => store.set(scoped, next), [store, scoped]);
  return [text, write];
}

/** Reads the revision of the draft kept under `key` as it is now. */
export function useDraftRevision(key: string): () => number {
  const { scope, store } = useDrafts();
  const scoped = `${scope}:${key}`;
  return useCallback(() => store.revision(scoped), [store, scoped]);
}

/**
 * The drafts kept under keys starting `prefix`, each as its key past the prefix and its text,
 * in the order they were first written.
 */
export function useDraftsUnder(prefix: string): readonly (readonly [string, string])[] {
  const { scope, store } = useDrafts();
  const scoped = `${scope}:${prefix}`;
  const read = useCallback(
    () =>
      JSON.stringify(store.under(scoped).map(([key, text]) => [key.slice(scoped.length), text])),
    [store, scoped],
  );
  const listed = useSyncExternalStore(store.subscribe, read, read);
  return useMemo(() => JSON.parse(listed) as [string, string][], [listed]);
}
