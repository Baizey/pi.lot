# Native Herdr mods

Optional desktop components for Herdr App 0.1.21 on Linux. Pi never installs or loads these mods. They don't depend on the [legacy reporter](../docs/herdr.md), the Herdr TUI or a pi.server connection.

- [Agents](agents.md) replaces the Agents **block** only. The folder and branch belong to the pane, not necessarily to the task. Spaces, tabs, pane headers and the attention system remain Herdr's.
- [Artifact inspector](viewer.md) opens local Markdown, HTML, MP4 and WebM links alongside the terminal. [Interactive pages and playback](viewer.md#optional-chromium-preview-linux) use an optional isolated Chromium renderer. Subsequent links reuse that tab's inspector. Existing image handlers take precedence.

## Stage without installing

From the pi.lot repository, with Node 24.2+ or 26 and an existing Herdr app home:

```sh
(
set -eu
app="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
stage="$HOME/.agent-tmp/pilot-herdr"
mkdir -p "$HOME/.agent-tmp"
node herdr/stage.mjs "$app/layouts/main.json" "$stage"
for mod in "$stage"/mods/*; do
    HERDR_APP_HOME="$stage" herdr-app check "$mod"
done
)
```

Continue only if staging and both checks succeed. The output must **not exist** before staging. In the instructions below, `$app` means your Herdr app home. For a personal layout with an existing image viewer, substitute that layout's JSON for `main.json`. The builder requires exactly one original `sheet-side` Agents block. It creates a new `layouts/pilot.json` and two mod directories. It does not import session data, saved layout clicks, keys or settings. The layout itself can contain private paths and references to other local mods. Keep the output local. The check command generates its own type files and checks eager rendering, not real input events.

## Try it in Herdr

Review the staged files first. **Mods run with your desktop user's authority**, outside Pi's sandbox. The inspector reads selected local files; its native image and HTML Reader views use Python. Video and explicit **Run page** can also launch a private Chromium process via Node and Playwright. Read [its limits](viewer.md) before installing.

1. Select Herdr's stock **main** layout before adding a new link handler. When first discovered, a handler can be added to the current personal layout automatically. Back up any personal layout first.
2. If either mod name or `pilot.json` is already installed, stop and compare the files. Never overwrite an existing personal mod. Copy the two staged mod folders into `$app/mods/` and the staged layout into `$app/layouts/`. Do not copy the staging directory over the app home.
3. Switch to **pi.lot** with the layout picker. Confirm `herdr-app status` reports no errors. Try a local Markdown path with Ctrl-click, check a second link reuses the pane, and verify the original image viewer still opens image links. Try both priority and grouped agent views.

To use just the inspector, copy only its folder and add `"artifact-inspector"` after existing entries in your personal layout's `link_handlers`. For just Agents, copy only `pilot-agents` and omit `"artifact-inspector"` from the new layout. No mod requires replacing a shipped file.

To revert, close the inspector panes, switch to your previous layout, remove only the new handler reference from any other personal layouts, then remove the newly installed layout and mod folders. Leave shared state, settings and unrelated mods intact.

## Development

Run `node --test --test-concurrency=1 herdr/test/*.mjs` separately from the Pi runtime suite. Check mod copies, not the source directories, so generated Herdr files stay out of version control. Test clicks, focus, layout, scroll and file loading in a disposable app home with its own core and display before rollout.

The Agents mod adapts Herdr App 0.1.21's shipped `sheet-side` code under the [Apache License 2.0](LICENSE-Herdr). Modified files identify the adaptation. Herdr's runtime and icon assets are not bundled.
