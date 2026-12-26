# Demo assets

`pnpm demo:assets` rebuilds every image, video and terminal recording in
`docs/assets/` from a seeded local Fyrden: the end-to-end suite's web stack
(`tools/ci/e2e/web-stack.ts`) with the screenshot gallery's `ada/atlas`
(`tools/ci/e2e/gallery-fixture.ts`). Run it after a change to the web UI, the
CLI or the MCP tools that the assets show, and commit what it writes. CI never
runs it. CI runs only this package's unit tests, which pin the file names the
README links (`src/contract.ts`).

## What it needs

- The repository's dependencies and Playwright's Chromium
  (`pnpm --filter @fyrden/ci-tools exec playwright install chromium`).
- On `PATH`: `ffmpeg` (with `ffprobe`), `img2webp` from libwebp, and
  [VHS](https://github.com/charmbracelet/vhs). On macOS:
  `brew install ffmpeg webp vhs`. The run checks for them first.

Turbo builds the web Worker first (`@fyrden/web#build`). A full run takes about
three minutes on a laptop (measured on an M-series Mac, 2026-12).

## What it writes

| File | What it is |
|---|---|
| `logo.svg`, `logo-dark.svg` | The header's brand mark and the "Fyrden" wordmark, for light and dark backgrounds |
| `screenshot-<name>-light.png`, `-dark.png` | `repo-home`, `pull-conversation`, `pull-files`, `agents`, `connect-agent` and `docs`, at 1440 CSS pixels and device scale 2, each ending below its content |
| `hero.mp4` | The demo, 1920 pixels wide at full quality, for uploading to GitHub or social sites |
| `hero.gif`, `hero.webp` | The same demo at 1280 pixels wide, looping, each under 8 MiB |
| `terminal-mcp.gif` | An agent's MCP session on a delegated token: `tools/list` narrowed by its grant, a pull request opened, a comment, `get_pull_request_status` |
| `terminal-cli.gif` | `fyrden auth`, `repo view`, `pr create`, `pr view` and `skills install` |
| `social-preview.png` | GitHub's social preview card, 1280 × 640: the logo, the pitch and a frame of the demo |

The demo (`src/hero.ts`) is fully scripted. An agent opens a three-layer stack
over MCP. A person reads its conversation and asks for a change in a review.
The agent pushes the fix and answers. The person then checks the stack's
readiness, previews the land in the pull request's Stack landing panel and
lands it. The preview lists the three layers in the order they merge into
`main`, bottom first. After the land, the panel shows it completed with all
three merged, and the left pane then lists each merged layer in that order.
The left pane also lists the agent's MCP calls as they are made. Time spent
waiting on the stack and on the Stack landing panel's requests is cut from the
video (`src/timeline.ts`). The pointer moves between actions instead of jumping
(Playwright's `screencast.showActions`).

The MCP recording runs `terminal/mcp-session.ts`, which uses the official MCP
client. It makes no claim to be any particular agent product.

## Options

| Variable | Effect |
|---|---|
| `FYRDEN_DEMO_ONLY=logos,screenshots,hero,terminals` | Rebuild only these groups. The social preview is rebuilt with `hero` |
| `FYRDEN_DEMO_DIR=<dir>` | Write somewhere other than `docs/assets` (absolute, or relative to the repository root) |
| `FYRDEN_DEMO_KEEP=1` | Keep the scratch directory with the demo's frames and the VHS tapes, and print its path. The tapes hold the local stack's tokens. |

Only a full run checks every file against the contract and GitHub's limits.

## The wordmark's outlines

`src/wordmark.ts` holds the "Fyrden" wordmark as outlines, so the logos need no
font. GitHub shows SVG images without web fonts. The outlines change only when
the header's font, weight or tracking does. The command that made them:

```sh
uvx --from 'fonttools[woff]==4.60.1' --with 'uharfbuzz==0.51.1' python tools/demo/wordmark/outline.py \
  apps/web/node_modules/@fontsource-variable/schibsted-grotesk/files/schibsted-grotesk-latin-wght-normal.woff2 \
  Fyrden 700 -0.015
```

`tools/demo/wordmark/outline.py` instantiates the variable font at weight 700, shapes the text with
HarfBuzz (kerning on), adds the tracking and prints the glyphs as one SVG path.
The path is kept in font units, rounded to a tenth, with the baseline at y = 0.
