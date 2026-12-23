# Pi status in Herdr

**Native Herdr (`herdr-app` + `herdr-core`): use Pi’s built-in terminal reporting.** Pi 1.11.0 already reports interactive status. You do not need the legacy socket extension, another status writer or a session reader. pi.lot works without Herdr.

| Channel | Owner | Control |
| --- | --- | --- |
| OSC 7501 — program status | Interactive Pi | Automatic after the terminal answers Pi’s support query. `PI_PROGRAM_STATUS=0` disables it; `1` sends without querying. |
| OSC 7577 — recovery command | Pi and a supporting terminal | Only when the terminal supplies `OSC7577_TOKEN`. Not a status channel. |
| Legacy `pane.report_agent` / `pane.report_agent_session` | Separate pi.lot extension for the older Herdr multiplexer | Disable `herdr/herdr-extension.ts` in `pi config`, or set `PILOT_HERDR_REPORTING=0` for that Pi process. Neither turns off Pi’s own reporting. |

## What the native app can show

Pi reports `app=pi` and the root program’s state. If status is absent, check for a disabled reporter or an intermediary such as tmux or screen that does not forward the protocol. Missing status means **unknown**, not idle. See **Program status** and **Program resume** in Pi 1.11.0’s `docs/terminal-setup.md`.

- `working` covers runs and compaction. A run can retry or continue after `agent_end`; Pi waits for `agent_settled` before reporting its final outcome.
- `blocked` means **needs input**, not necessarily permission. Pilot’s terminal policy selectors request `permission` with the fixed message `Policy approval required`, including when a child needs a decision at the root. The optional denial reason and `/server login` use Pi’s standard `question` inputs. Settings and unrelated dialogs can also block. Pi tracks the visible inline dialog: a different prompt can cover it, and status can return to work between steps. Make decisions in Pi.
- Pi can report `done`, `error` or `idle` (including cancellation). The native app’s `AgentInfo.status` in 0.1.21 exposes only `working`, `blocked`, `done` and `idle`. `done` denotes unseen completion and becomes `idle` when viewed, possibly on another client. Do not interpret it as proof of success. `since` may be null and does not reset on that acknowledgement.

[Retained Pilot children](subagents.md#current-boundary) are SDK sessions in the root process, not terminals created by `hc run`. Background children and automatic policy reviews do not independently report human waits. A root can be idle while descendants work.

**Privacy and recovery.** Pi’s optional status message can include a session name, dialog title or first line of an error. It is not a safe metadata feed. Resume is separate: Pi consumes the terminal-provided token at startup and can register an authenticated command containing a session reference, working directory and original resource or restriction flags. An eligible kept core terminal can use it after loss, or fall back to a shell. Normal Pi quit clears its command. Do not set or forward the token, mine resume arguments for identity, or assume a restored terminal is the previous Pi session.

## Tab and worktree attribution

Use the native app’s live `agents()` entry for the current machine-qualified terminal address, pane and tab. If showing pane context, match `panes()` by that exact terminal, pane and tab. Discard ambiguous or stale matches. A space’s branch describes its first terminal; a pane’s nullable branch describes its folder. **Neither identifies the checkouts an agent is working on.** One root or child can touch several trees or none, independent of its starting directory.

`HC_TERMINAL_ID` identifies a terminal on its own core, not a Pi session. A shell can run successive programs and kept terminals can recover in place. `hc` labels are mutable terminal metadata; `herdr.space` and `herdr.tab` affect placement. Do not change them for attribution. pi.lot publishes no task or worktree labels. Do not infer activity from titles, terminal text, session files or [approval logs](policy.md#audit-logs).

For the installed versions, see the native app’s generated `herdr.d.ts` and `AGENTS.md` (spaces, tabs and terminals) and the `hc --skill` manual (status, recovery and cleanup).

## Legacy socket extension only

The package lists both `src/pilot-extension.ts` and `src/herdr/herdr-extension.ts` by default. They can be enabled independently in `pi config`. With Pi 1.11, `+src/pilot-extension.ts` alone force-includes Pilot but does **not** exclude the other entry. An explicit `-src/herdr/herdr-extension.ts` excludes the socket adapter. pi.lot never rewrites those filters.

The adapter activates only for an interactive root with `HERDR_ENV=1`, `HERDR_PANE_ID` and a valid local `HERDR_SOCKET_PATH`. If you already use the adapter from `herdr integration install pi`, disable one of the two **socket** reporters. pi.lot does not scan for the upstream adapter or consume its `herdr:blocked` event.

- It sends `working`, `idle` (including completed runs) or `blocked`. Manual compaction counts as work. Pilot’s explicit human policy waits take priority over server sign-in waits. These spans can cover multiple dialogs; general settings and unrelated prompts do not count. Without Pilot only lifecycle reporting remains.
- Reports include the pane ID, status, a fixed wait label when applicable, and Pi’s absolute session path or fallback ID when available. They do not include request text, credentials, tool arguments or a resume command. Only trust socket settings from the intended host. Delivery is best effort; an unavailable socket does not block Pi. Session replacement cancels pending delivery without erasing the resume reference. The legacy host releases the pane on process exit.

Wire compatibility: Herdr [v0.9.5 Pi adapter](https://github.com/herdrdev/herdr/blob/v0.9.5/src/integration/assets/pi/herdr-agent-state.ts) (integration 9, `herdr:pi`) and [release contract](https://github.com/herdrdev/herdr/blob/v0.9.5/src/integration/tests.rs), [Apache-2.0](https://github.com/herdrdev/herdr/blob/v0.9.5/LICENSE). The implementation in `src/herdr/` does not bundle the upstream adapter.

## Focused offline verification

With the pinned development dependencies installed, run:

```sh
node --import jiti/register --test --test-concurrency=1 test/herdr-native.test.ts
```

This drives Pilot’s policy flow through Pi’s inline dialogs and native status reporter with a synthetic request and in-memory terminal. It checks wait labels, redaction of request details, cancellation, dialog stacking and settlement. It does not start Pi or Herdr, test terminal negotiation or verify live recovery. `test/herdr-reporting.test.ts` covers the separate legacy adapter.
