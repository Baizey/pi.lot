# Artifact inspector

A read-only pane for **native Herdr app 0.1.21**, not Herdr TUI or a Pi extension. It does not need an agent, repository, project profile or terminal scan.

## Open and navigate

- **Ctrl-click a local Markdown path** such as `./docs/review.md` (Cmd-click on macOS). The first click splits to the right of that terminal; later clicks reuse the one inspector in that tab. Herdr skips bare filenames. A recognized `:12:3` or `#L12` suffix opens Source with a line excerpt and whole-line selection. Column is reported as given, not interpreted as a byte offset. Range links use the first line.
- **New inspector beside this pane** in the command palette creates a fresh split. Choose **Open…** or drop a local file on the inspector. This also works for an empty restored pane. If several inspectors were created manually in one tab, use Open/drop in a specific one or close the extras; link routing and the zoom button won't guess the owner.
- **Pin** keeps the current file. Later Markdown clicks queue the latest path without reading it. **Switch** opens that file and resumes following. **Unpin** discards the queued path and follows future clicks. Explicit Open/drop replaces the document even when pinned. **Reload** rereads the current file. No polling, watcher or automatic resource loading.
- **Full width / Restore** uses native `pane.zoom` on the inspector's explicit pane ID. It keeps the document, mode and image viewport in the same tab, not a new tab or floating window. A tab with only one pane doesn't need the toggle. Links in a zoomed tab ask you to unzoom first.

`pane.split` has no `focus: false`. A link-triggered split immediately requests focus back on the previously focused pane, in command order. Reuse, pin handoff and completed reads never issue focus commands. Explicit palette splits and zoom use Herdr's normal user-initiated focus behavior.

## What renders

| Input | Inspector behavior |
| --- | --- |
| `.md`, `.markdown` | Selectable native Markdown and read-only source. Raw HTML is literal, link actions are overridden, and every `![` image opener is neutralized before parsing, including in examples. Source retains markup, normalizing line endings. |
| `.png`, `.jpg`, `.jpeg`, `.webp`, `.bmp`, `.gif` | Explicit Open/drop. First frame, EXIF orientation, fit, 1:1, buttons, pointer-centred wheel/pinch zoom, drag to pan, double-click to toggle fit/actual size. |
| `.htm`, `.html` | Explicit Open/drop. A best-effort **Reader** extracts text blocks and headings with Python's standard `HTMLParser`. Only native text children are drawn. No browser, script execution, CSS, forms, images, link actions or embedded resources. Source remains available. |
| `.mmd`, `.mermaid`, first fenced `mermaid` block in Markdown | Native **Diagram** view for the small flowchart subset below. No Mermaid JavaScript, CLI or external assets. Unsupported diagrams stay readable as source. |
| Other UTF-8 text, including SVG, logs, JSON and code | Explicit Open/drop, read-only source. No source evaluation or SVG rendering. |
| Video | No playback, conversion or automatic external launch. The installed native mod API has no video player. |

Example for **Diagram**:

```mermaid
flowchart TD
A[Review] --> B{Ready?}
B -->|Yes| C[Ship]
B -->|No| D[Revise]
```

Supported: `graph` or `flowchart` with TD, TB or LR; simple IDs, `[box]`, `(label)` and `{decision}` nodes, `-->` arrows and `-->|label|` edges. Decisions are highlighted. Up to 16 Ki text units, 64 statements, 24 nodes and 32 edges. Cycles, level-skipping or duplicate edges, labels covering a crossing at the midpoint, styling, directives, interactive callbacks and other diagram types are not supported. This is not a full Mermaid layout engine.

## Integration, storage and limits

- Copy the entire `mods/artifact-inspector/` folder including `render.py`. Its name is used for routing and helper lookup. In the intended personal layout, keep existing `link_handlers` in order, e.g. `["image-viewer", "artifact-inspector"]`. Herdr can enroll newly discovered handlers in a personal layout. `place: none` avoids an always-docked copy. No new layout block, global key or overlay is required.
- Only local **Markdown** file links are registered. Image clicks still go to the existing `image-viewer`, including its own zoom and **Beside chat** workflow. Other extensions, URLs, unresolved paths, remote sources and absent model panes pass through. The inspector uses Herdr's resolved path, never terminal text, raw URLs or file references inside a document.
- Pane props are intentionally omitted. A null-props view and its link handler share Herdr's disk-backed, per-mod `localStorage`. One tab/path/location request is removed on consumption; requests older than ten seconds are rejected. An interrupted handoff can leave the path on disk until replaced or discarded. No content or path is published to shared pane props or shared mod state. Documents and pins are in memory; restored panes normally start empty.
- Native `readTextFile` reads at most 1 MiB UTF-8. Binary controls, empty files and over 256 Ki UTF-16 units are rejected. Markdown layout is limited to 64 Ki units and 2,000 lines. A ten-second UI deadline and request version prevent stale display, not OS-level cancellation. The native text API has no regular-file check. Local paths may resolve through symlinks or mounted filesystems; this is **not** a sandbox.
- Only explicit image or HTML opens/reloads use a program: `/usr/bin/python3 -I -B <appHome>/mods/artifact-inspector/render.py <kind> <absolute-path> <appHome>`, with separate arguments and no shell. Linux system Python is required for these two modes; **Pillow** only for images. The helper rejects non-regular files and final symlinks. Limits: 8 seconds wall time, 6 CPU seconds, 512 MiB address space. HTML input is limited to 1 MiB; the reader falls back to source for large or complex documents. Images are limited to 32 MiB input, 16 MP and 16,384 px per side.
- Herdr loads images from its own app directory. The helper writes a uniquely named, metadata-stripped PNG under private `<appHome>/data/artifact-inspector/`. The mod removes its own preview on replacement, stale completion or close. Crashes or cancellation may leave a file. Age does not prove a preview is unused; clean up leftover `preview-*.png` files in this directory only with Herdr closed. The original is never modified. No network APIs or media players are used.

## Verification

Run `node --test --test-concurrency=1 herdr/test/viewer*.test.mjs` with a current Node supporting `module.registerHooks` (tested with Node 26). These focused tests exercise the host boundary with doubles and run the real local helper on synthetic files; helper cases report skips if prerequisites are missing. Run `herdr-app check` on a **copy** under an isolated `HERDR_APP_HOME` with displays unset. It generates declarations in the checked folder. It validates eager elements and rules, not actual clicks, focus, async loads or layout.

For an interactive check on a private display: click two Markdown paths, confirm one right split and uninterrupted chat typing, pin before the third click, switch, then toggle Full width twice. Try the flowchart above, a line suffix, an HTML page with external resources and a local PNG. Check that the PNG pans, zooms and disappears from the cache on close, that video reports unsupported, and that ordinary image clicks still use the existing handler.
