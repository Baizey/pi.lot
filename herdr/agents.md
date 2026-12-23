# Native Agents sidebar

Use `{"mod":"pilot-agents"}` as the **content of the existing `agents` block** in a personal Herdr app layout. No props. Keep the `sidebar` container and the other `sheet-side` blocks (top, spaces and footer). This is a desktop mod, not a Herdr TUI extension. It does not change how agents report status or start them.

## Reading the list

- Select a row to focus its pane. The title still uses the space, named tab or agent title according to the active grouping. Hover for unabridged context. A remote machine name also appears inline at normal sidebar widths.
- **Pane** means the terminal's observed **folder basename** and, if reported, **Git branch**. The full folder and branch are in the tooltip. The observation requires the same pane ID, terminal address and tab, including machine prefixes. No match or no fields means no second line. A helper never inherits its parent's folder.
- This is **not** a list of checkouts the agent has used. A terminal can stay in one directory while its agent works elsewhere. The mod does not read terminal output, scan repositories, infer worktrees from paths, or request pi.lot activity.
- `!` means **Needs you**, a spinner means working, a filled dot means done and a ring means idle. Status and elapsed time keep fixed slots. The clock uses Herdr's state-change time, or first observation when unavailable. Looking at a finished agent does not reset its clock.
- Hover to pin or unpin. Above the compact breakpoint the action has its own slot; at 160–219 px it borrows the time slot. Neither changes the title width. Pins and their order reflect core-confirmed state, not speculative local writes.
- Use the heading's sort button to switch between **Grouped by space** and **Priority**. Pinned agents come first. Priority uses urgency, then recency. Section headings fold their groups. Navigation order includes folded groups. Below 160 px the rail shows agents without context; `»` restores the sidebar width.
- Select the app icon or helper chevron to fold helpers. Blocked helpers override this fold and escalate their parent. A helper with a listed agent focuses its terminal; others open in Herdr's peek. A kept helper is nested unless pinned or shown on the rail.

The mod uses Herdr's `agents` sort popup, `agents.sort`, `helpers` layout option, remembered sidebar width and `workspace-chrome` icons. Its own per-mod storage contains Idle and helper folds and address-keyed status times, not pane paths or branches. It does not read or migrate the shipped mod's private preferences. Confirmed terminal pins and the shared sort choice carry over; private folds start from defaults.

## Source and checks

Adapted from Herdr app **0.1.21**: `mods/sheet-side/agents.js` (titles, sorting, elapsed labels, hierarchy and controls), `mods/sheet-side/main.js` (Agents heading, sort and scrolling), `mods/sheet-side/sidebar.js` (rail width restoration). Changes include the standalone block, separate model, exact pane line, flat fixed-slot rows, stronger selected text, helper urgency in collapsed indicators, native `terminal.pin` instead of direct core label writes, and core timestamps with local fallback.

From the repository root, `node --test --test-concurrency=1 herdr/test/agents.test.mjs` exercises the model with invented data and no Herdr connection. Run `herdr-app check` only on a disposable copy with an isolated `HERDR_APP_HOME`; it can generate declarations and editor files. It validates initial construction, not layout or pointer behavior. For an interactive review, compare both sort modes and the rail, long labels, hover/pin without title movement, switching, and a folded helper that becomes blocked.
