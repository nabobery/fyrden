import { Component, lazy, type ReactNode, Suspense } from "react";
import { OMITTED_REASON, type Thread } from "../../lib/pulls.js";
import type { FileEntry } from "../changed-file.js";
import type { PatchStart } from "./patch.js";
import { PlainDiff, UndrawnDiff } from "./plain-diff.js";
import { type LinePick, LineThreads } from "./thread.js";

const FileDiffView = lazy(() => import("./file-diff.client.js"));

export type Patches =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "stale" }
  | { state: "loaded"; byName: ReadonlyMap<string, string | null> };

export function patchOf(patches: Patches, file: string): string | null {
  return (patches.state === "loaded" && patches.byName.get(file)) || null;
}

class RendererBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function noHunksText(file: FileEntry): string {
  if (file.patch_omitted) return OMITTED_REASON[file.patch_omitted];
  if (file.status === "renamed") return "Renamed without changes.";
  if (file.status === "changed") return "Only its mode changed.";
  if (file.status === "added") return "An empty file was added.";
  if (file.status === "removed") return "An empty file was removed.";
  return "No changes to show.";
}

export function FileChanges({
  file,
  patches,
  preview,
  near,
  threads,
  viewer,
  canAct,
  headSha,
  mergeBaseSha,
  diffStyle,
  onPick,
}: {
  file: FileEntry;
  patches: Patches;
  /** The start of its hunks, sent with the page and of the page's own comparison. */
  preview: PatchStart | undefined;
  /** It has come near the screen: only then is it drawn. */
  near: boolean;
  /** The threads on lines its hunks show. */
  threads: Thread[];
  viewer: string | null;
  canAct: boolean;
  headSha: string;
  mergeBaseSha: string;
  diffStyle: "unified" | "split";
  onPick: (pick: LinePick) => void;
}) {
  const plain = preview && <PlainDiff {...preview} />;
  if (!file.hasPatch) return <p className="muted">{noHunksText(file)}</p>;
  if (patches.state === "loading") return plain ?? <p className="muted">Loading changes…</p>;
  if (patches.state === "failed")
    return (
      <>
        <p className="error">The changes could not be loaded; reload the page.</p>
        {plain}
        <LineThreads threads={threads} viewer={viewer} canAct={canAct} />
      </>
    );
  if (patches.state === "stale")
    return (
      <p className="error">
        The pull request changed since this page was loaded.{" "}
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </p>
    );
  const patch = patchOf(patches, file.filename);
  if (patch === null) return <p className="muted">{noHunksText(file)}</p>;
  if (!near) return plain ?? <p className="muted">Changes are drawn when you scroll to them.</p>;
  const cacheKey = `${mergeBaseSha}..${headSha}:${file.filename}`;
  return (
    <RendererBoundary
      key={cacheKey}
      fallback={
        <>
          <p className="error">These changes could not be drawn; here they are as text.</p>
          <pre className="patch-text">{patch}</pre>
          <LineThreads threads={threads} viewer={viewer} canAct={canAct} />
        </>
      }
    >
      <Suspense
        fallback={<UndrawnDiff patch={patch} threads={threads} viewer={viewer} canAct={canAct} />}
      >
        <FileDiffView
          path={file.filename}
          previousPath={file.previous_filename}
          status={file.status}
          patch={patch}
          cacheKey={cacheKey}
          diffStyle={diffStyle}
          threads={threads}
          viewer={viewer}
          canAct={canAct}
          onPick={onPick}
        />
      </Suspense>
    </RendererBoundary>
  );
}
