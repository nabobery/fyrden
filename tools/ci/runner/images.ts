/**
 * The job image the runner's label names; the runner itself runs in it too
 * (it needs nothing else). Pinned to the multi-platform index (linux/amd64 and
 * linux/arm64) `node:24-slim` named on Docker Hub, read with
 * `docker buildx imagetools inspect node:24-slim` on 2026-11-15 (image created
 * 2026-11-11, docker-node 1274f3ee, bookworm-slim). The runner takes the
 * digest in a label (measured with both pinned releases).
 */
export const JOB_IMAGE =
  "node:24-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
/**
 * Where the runner itself runs for jobs that use actions: it clones them with
 * `git`, which the job image lacks. Pinned to the multi-platform index of
 * `buildpack-deps:bookworm-scm` on Docker Hub, read with
 * `docker buildx imagetools inspect buildpack-deps:bookworm-scm` on
 * 2026-11-29 (image created 2026-11-24, docker-library revision d0ecd4b7).
 */
export const RUNNER_GIT_IMAGE =
  "buildpack-deps:bookworm-scm@sha256:c1074fbc2283024832adb97a9dab3f7717bbbb49e606cd00ccbfcdcb4ca92c8d";
