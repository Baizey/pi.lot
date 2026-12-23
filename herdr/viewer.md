# Artifact inspector

A read-only pane for **native Herdr app 0.1.21**, not Herdr TUI or a Pi extension. It does not need an agent, repository, project profile or terminal scan.

## Open and navigate

- **Ctrl-click a local Markdown, HTML, MP4 or WebM path** such as `./docs/review.md` (Cmd-click on macOS). The first click splits to the right of that terminal; later clicks reuse the one inspector in that tab. Herdr skips bare filenames. A recognized `:12:3` or `#L12` suffix opens Source with a line excerpt and whole-line selection. Column is reported as given, not interpreted as a byte offset. Range links use the first line.
- **New inspector beside this pane** in the command palette creates a fresh split. Choose **Open…** or drop a local file on the inspector. This also works for an empty restored pane. If several inspectors were created manually in one tab, use Open/drop in a specific one or close the extras; link routing and the zoom button won't guess the owner.
- **Pin** keeps the current file. Later supported clicks queue the latest path without reading it. **Switch** opens that file and resumes following. **Unpin** discards the queued path and follows future clicks. Explicit Open/drop replaces the document even when pinned. **Reload** rereads the current file. For HTML this stops the browser and returns to a native view.
- **Full width / Restore** uses native `pane.zoom` on the inspector's explicit pane ID. It keeps the document, mode and image viewport in the same tab, not a new tab or floating window. A tab with only one pane doesn't need the toggle. Links in a zoomed tab ask you to unzoom first.

`pane.split` has no `focus: false`. A link-triggered split immediately requests focus back on the previously focused pane, in command order. Reuse, pin handoff and completed reads never issue focus commands. Explicit palette splits and zoom use Herdr's normal user-initiated focus behavior.

## What renders

| Input | Inspector behavior |
| --- | --- |
| `.md`, `.markdown` | Selectable native Markdown and read-only source. Raw HTML is literal, link actions are overridden, and every `![` image opener is neutralized before parsing, including in examples. Source retains markup, normalizing line endings. |
| `.png`, `.jpg`, `.jpeg`, `.webp`, `.bmp`, `.gif` | Explicit Open/drop. First frame, EXIF orientation, fit, 1:1, buttons, pointer-centred wheel/pinch zoom, drag to pan, double-click to toggle fit/actual size. |
| `.htm`, `.html` | **Reader** extracts text only. **Source** shows markup. Neither executes scripts. **Run page** explicitly starts an interactive Chromium preview, even for script-only documents. |
| `.mmd`, `.mermaid`, first fenced `mermaid` block in Markdown | Native **Diagram** view for the small flowchart subset below. No Mermaid JavaScript, CLI or external assets. Unsupported diagrams stay readable as source. |
| Other UTF-8 text, including SVG, logs, JSON and code | Explicit Open/drop, read-only source. No source evaluation or SVG rendering. |
| `.mp4`, `.webm` | Starts paused in a Chromium player with native play, seek, mute and volume controls. Codec support depends on the browser. No external player fallback. |

Example for **Diagram**:

```mermaid
flowchart TD
A[Review] --> B{Ready?}
B -->|Yes| C[Ship]
B -->|No| D[Revise]
```

Supported: `graph` or `flowchart` with TD, TB or LR; simple IDs, `[box]`, `(label)` and `{decision}` nodes, `-->` arrows and `-->|label|` edges. Decisions are highlighted. Up to 16 Ki text units, 64 statements, 24 nodes and 32 edges. Cycles, level-skipping or duplicate edges, labels covering a crossing at the midpoint, styling, directives, interactive callbacks and other diagram types are not supported. This is not a full Mermaid layout engine.

## Optional Chromium preview (Linux)

**Run page** executes local JavaScript. Only use it with pages you trust. It reads the file again, not a frozen copy of what Reader displayed. For a self-contained HTML file, that's all you need. **+ Assets…** explicitly selects additional CSS, JavaScript, images, fonts or media under the HTML folder and restarts the page. Select all required files, not a directory. Only selected files are snapshotted. Reader, Source, Reload, switching files or closing the pane ends that session. There is no automatic script execution on Ctrl-click, and no agent integration or pairing required.

- HTML: 8 MiB maximum for Run page, 32 MiB including up to 64 assets. Use normal, non-hidden paths; no links, parent traversal or special files. Paths with a local `./` prefix work. Assets resolve relative to the page folder. No server, full browser navigation, tools, downloads, clipboard sync or profile access. Basic typing, arrows, pointer and scrolling are forwarded, not desktop shortcuts or a complete IME. HTML is muted.
- Video: 128 MiB maximum, single regular file, MP4 or WebM. The player reads bounded ranges. Click the controls for playback. **Full width** zooms the native pane. New players start muted at 25% until you change the controls; only the last volume and mute flag are shared, in private `data/artifact-inspector/browser/sound.json`. Changing one player does not change others already open. Hidden tabs pause video; press play again when visible.
- Requirements: system Python 3, Node 22.7+ at `/usr/bin/node`, `/usr/local/bin/node` or `/home/linuxbrew/.linuxbrew/bin/node`, and `playwright-core` in `~/.local/share/playwright/node_modules/`. The helper looks for `/usr/bin/google-chrome-stable`, `/usr/bin/chromium` or `/usr/bin/chromium-browser`, then the newest installed Playwright Chromium headless shell under `~/.cache/ms-playwright/`. No automatic downloads. Verified with Node 26, Playwright Core 1.63.0 and headless shell 160 (build 1259). A browser without H.264/AAC support may require WebM. Firefox does not implement this rendering transport.

For a **fresh** installation without an existing Playwright setup, the following optional steps install the driver in that dedicated location and a sandboxed browser binary in Playwright’s cache. Check the directory first; don't replace an existing setup. These are not Pi dependencies.

```sh
(
set -eu
pw="$HOME/.local/share/playwright"
test ! -e "$pw" && test ! -L "$pw" || exit 1
mkdir -p "$pw"
npm install --prefix "$pw" --ignore-scripts --no-audit --no-fund playwright-core@1.63.0
# Only if no supported Chrome/Chromium is installed:
"$pw/node_modules/.bin/playwright-core" install --only-shell chromium
)
```

Each open starts a fresh, sandboxed browser controlled over a private pipe, with no debugging listener or persistent login profile. The offline context uses an in-memory response list, separate viewer and artifact origins, an opaque sandboxed frame, restrictive content policies and blocked service workers. Pages cannot ask the helper to read new paths. These browser controls are **not** OS network isolation or protection from hostile code, browser bugs, resource exhaustion or other software running as your user. For untrusted documents stay in Reader or Source.

Herdr displays captured frames, not a reparented window. Its image cache ignores changes under `data/` and batches changes under `mods/`. A private, temporary `mods/stream-<32 hex digits>/` directory holds a bounded rotation of JPEGs, no JS or manifest. Frames wait about 100 ms before display to avoid invalidating them mid-paint. Expect some interaction and picture delay. The renderer requires a writable app home, working file notifications and a private `data/artifact-inspector/browser/`. It limits the viewport to 1920 × 1200 and 2 MP. Closing signals the helper; it also exits after five seconds without client input or heartbeats. If a crash leaves temporary files, with Herdr and helpers stopped remove only confirmed orphan stream directories in the two locations above, not the audio settings or other mods.

## Integration, storage and limits

- Copy the entire `mods/artifact-inspector/` folder including `render.py`. Its name is used for routing and helper lookup. In the intended personal layout, keep existing `link_handlers` in order, e.g. `["image-viewer", "artifact-inspector"]`. Herdr can enroll newly discovered handlers in a personal layout. `place: none` avoids an always-docked copy. No new layout block, global key or overlay is required.
- Only local **Markdown, HTML, MP4 and WebM** file links are registered. Image clicks still go to the existing `image-viewer`, including its own zoom and **Beside chat** workflow. Other extensions, URLs, unresolved paths, remote sources and absent model panes pass through. The inspector uses Herdr’s resolved path, not terminal text or raw URLs.
- Pane props are intentionally omitted. A null-props view and its link handler share Herdr's disk-backed, per-mod `localStorage`. One tab/path/location request is removed on consumption; requests older than ten seconds are rejected. An interrupted handoff can leave the path on disk until replaced or discarded. No content or path is published to shared pane props or shared mod state. Documents and pins are in memory; restored panes normally start empty.
- Native `readTextFile` reads at most 1 MiB UTF-8. Binary controls, empty files and over 256 Ki UTF-16 units are rejected. Markdown layout is limited to 64 Ki units and 2,000 lines. A ten-second UI deadline and request version prevent stale display, not OS-level cancellation. The native text API has no regular-file check. Local paths may resolve through symlinks or mounted filesystems; this is **not** a sandbox.
- Native image and HTML Reader opens use a separate program: `/usr/bin/python3 -I -B <appHome>/mods/artifact-inspector/render.py <kind> <absolute-path> <appHome>`, with separate arguments and no shell. Linux system Python is required for these two modes; **Pillow** only for images. The helper rejects non-regular files and final symlinks. Limits: 8 seconds wall time, 6 CPU seconds, 512 MiB address space. HTML input is limited to 1 MiB; the reader falls back to source for large or complex documents. Images are limited to 32 MiB input, 16 MP and 16,384 px per side.
- Herdr loads images from its own app directory. The helper writes a uniquely named, metadata-stripped PNG under private `<appHome>/data/artifact-inspector/`. The mod removes its own preview on replacement, stale completion or close. Crashes or cancellation may leave a file. Age does not prove a preview is unused; clean up leftover `preview-*.png` files in this directory only with Herdr closed. The original is never modified.

## Verification

Run `node --test --test-concurrency=1 herdr/test/viewer*.test.mjs` with a current Node supporting `module.registerHooks` (tested with Node 26). These focused tests exercise the host boundary with doubles and run the real local helper on synthetic files; helper cases report skips if prerequisites are missing. Run `herdr-app check` on a **copy** under an isolated `HERDR_APP_HOME` with displays unset. It generates declarations in the checked folder. It validates eager elements and rules, not actual clicks, focus, async loads or layout.

Set `HERDR_BROWSER_CHECK=1` to also run a synthetic, real Chromium test of the staged helper, suspension, local script selection, input and abandonment. This needs the optional browser prerequisites.

For an interactive check on a private display: click two Markdown paths, confirm one right split and uninterrupted chat typing, pin before the third click, switch, then toggle Full width twice. Try the flowchart above, a line suffix, an HTML page with external resources and a local PNG. Check that the PNG pans, zooms and disappears from the cache on close, that a video starts paused and remembers sound settings on reopen, and that ordinary image clicks still use the existing handler.
