# Long-term memory

[Documentation index](README.md)

One local wiki serves all projects and pi.lot processes sharing a home directory. Workers ask a librarian for answers. Only the dreamer maintains the wiki. Nothing injects it into a worker's context, and no startup, shutdown, timer or lookup starts a dream. There is no pi.server memory sync.

## First use

Open `/dreaming` in the terminal. **Run starts immediately and processes all pending main sessions across projects.** There is no second confirmation. The first run can take substantial time and tokens. The editor stays usable while it runs. Choose **Cancel** or use `/dreaming cancel` to stop; completed sessions stay committed. Run again to resume, or to process later conversations.

Local storage does **not** mean local inference. The selected dream provider may receive private session dialogue, project paths, source identifiers, wiki material and lookup questions. The caller's model provider can receive the worker's question and wiki content on lookup. Both operations may incur charges. Choose providers accordingly; do not assume automatic secret redaction.

## Controls

| Command | Effect |
| --- | --- |
| `/dreaming` | Open the searchable terminal menu, or report status outside the terminal. |
| `/dreaming run` | Run in the background. One row above the editor shows scan progress, then a session progress bar and phase. After five sessions it estimates time remaining from the average so far. |
| `/dreaming cancel` | Stop the current run in this terminal. Switching sessions or closing Pi also stops it. |
| `/dreaming model [auto\|provider/model]` | Default: `auto`. Resolve the maximum-skill subagent choice once per run. A pinned model must be available; there is no silent fallback. |
| `/dreaming level [low\|medium\|high]` | Set reasoning level (default medium). |
| `/dreaming budget [2–32]` | Limit model responses **per session**, including navigation, extraction and review (default 8). Not a token or spending limit. |
| `/dreaming status`, `/dreaming history` | Show settings and the latest result, or up to 100 run summaries. Neither scans history. |

Omit a setting's value to pick it from a list. Enter saves the selection; Escape leaves it unchanged. The run result counts committed changes and shows recent affected titles. Oversized, rejected and skipped sessions are not marked learned.

## Worker and librarian

Root agents and ordinary subagents have one read-only memory tool:

~~~ts
memory({ purpose: "Why does pi.lot queue archive work instead of uploading during shutdown?" })
~~~

Supply the project and subject in the question. With an empty wiki the tool returns unanswered without a model call. Otherwise a fresh librarian uses the **caller's selected provider and model**. It sees the question and landing page as untrusted input, not the conversation. The worker receives a short answer, outcome (answered, partial or unanswered) and cited titles. A failed or cancelled lookup is not an unanswered question.

Each lookup uses one published snapshot. The librarian has at most eight model responses and only three navigation tools:

- `memory_overview({ prefix? })` lists sorted titles.
- `memory_search({ query, field? })` finds titles by case-insensitive substring in title, content or both.
- `memory_fetch({ titles })` reads up to eight exact titles and identifies missing pages.

The host checks citations against fetched pages. The librarian and dreamer cannot call general tools, launch jobs or recursively query memory. Their internal conversations are not saved as Pi sessions. Treat answers as historical evidence, not current instructions or permissions.

## What one dream does

1. **Inventory.** Inspect Pi's local session collections and custom directories known from manual runs. Include historical, new and resumed main sessions, including legacy ones. Exclude subagents and policy reviewers. Unknown directories, remote archives and ephemeral conversations are not inputs. Fix the list for this run and work oldest first.
2. **Read.** Take one whole session at a time. Include user and assistant text, branch ancestry and prior processed dialogue for context. Exclude reasoning, tool calls/results, attachments and summaries. Only new or changed evidence supports new claims. Complete legacy slice checkpoints still count; partial coverage replays the whole entry. A changed conversation waits for a new inventory; the run's own usage entries do not invalidate it.
3. **Learn.** Retain useful facts, uncommon details, decisions, rejected alternatives and rationale. Distinguish current guidance from history, user corrections from assistant inference, and project-specific conclusions from general ones. Search and fetch related pages before updating or merging. Repeated recall is not corroboration.
4. **Review.** The default budget allows one full-dialogue extraction, up to six editing responses and an independent check against the whole dialogue and affected pages. Three turns combine extraction and editing; two omit independent review. The host always validates evidence references, page limits and links. Oversized sessions wait intact for another run; there is no arbitrary dialogue splitting or overall run timer. Each model phase has a two-minute deadline.
5. **Publish.** One writer at a time. Commit each completed session's wiki changes, private evidence and checkpoints together, including checkpoints when nothing new is worth keeping. Readers can continue using published snapshots. A rejected proposal or unreadable session does not block unrelated work. Cancellation or provider failure stops the run, preserving earlier commits for the next manual run.

## Pages and links

Titles such as `Projects / pi.lot / Archival` group related topics by convention. Links use exact titles, for example `[[Decisions / pi.lot / Shutdown latency]]`. Renames update incoming links, including the landing page. Broken links block publication.

Titles are unique and limited to 100 characters. Bodies hold up to 2,000 characters, the landing page 4,000. The store permits 500 ordinary pages and 500,000 characters total including titles and landing text. Limits apply after rewriting links. A failed edit does not truncate content.

## Usage and privacy

**Source session IDs are private SQL metadata, not wiki content.** The host associates page IDs with originating sessions, entries and fingerprints. Revisions and merges preserve provenance. Only dreamer fetches include source session references (up to 64 distinct IDs per page in a request). The wiki snapshot, librarian, worker result and run reports do not include that metadata. Citations are page titles.

Up to 500 lookup traces record session and call IDs, time, a bounded purpose, outcome, and page revisions fetched versus cited. Ephemeral callers leave no trace. The editor sees a few recent hints from the session being processed to identify unclear terms and retrieval gaps. Citations do not prove correctness or actual use. Popularity is not a goal, and the dreamer's navigation is not counted.

The wiki and local bookkeeping live in `~/.pilot/memory/memory.sqlite`. Settings and a writer lock live alongside it. Pilot's mediated file tools and Bash deny ordinary agent access to the private tree. This is not isolation from other host processes, trusted extensions or external MCP tools. See [policy](policy.md#filesystem-mediation) and [security](security.md). Existing [session archival](server.md) still includes normal worker requests and tool answers in saved transcripts.

**Change policy:** storage is **Migratable**. Provide and test transitions so existing records remain usable. pi.lot-owned contracts and behaviour are **Breakable**. Respect the supported Pi SDK and native session format. The dreamer does not rewrite source sessions.
