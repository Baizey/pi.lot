# Long-term memory

[Documentation index](README.md)

One local wiki serves all projects and pi.lot processes sharing a home directory. Workers ask a librarian for answers. Only the dreamer maintains the wiki. Nothing injects it into a worker's context, and no startup, shutdown, timer or lookup starts a dream. There is no pi.server memory sync.

## First use

Open `/memory` in the terminal and choose **Dream**, or use `/memory dream`. **Dreaming starts immediately and processes all pending main sessions across projects.** There is no second confirmation. The first run can take substantial time and tokens. The editor stays usable while it runs. Choose **Cancel** or use `/memory cancel` to stop; completed sessions stay committed. Run again to resume, or to process later conversations.

Dreams send dialogue, project paths, wiki material and lookup hints to the selected dream provider. Lookups send the question and relevant wiki content to the caller's provider. Both can incur charges. Memory prompts ask models to omit credentials, not personal preferences. There is no automatic secret redaction.

## Controls

| Command | Effect |
| --- | --- |
| `/memory` | Open the searchable menu: Dream (or Cancel), Config, Status, History. Outside the terminal, show status. |
| `/memory dream` | Run in the background. One row above the editor shows scan progress, then a session progress bar and phase. After five sessions it estimates time remaining from the average so far. |
| `/memory cancel` | Stop the current run in this terminal. Switching sessions or closing Pi also stops it. |
| `/memory config` | Choose Model, Reasoning level or Readers. |
| `/memory config model [auto\|provider/model]` | Default: `auto`. Resolve the maximum-skill subagent choice once per run. A pinned model must be available; there is no silent fallback. |
| `/memory config level [low\|medium\|high]` | Set reasoning level (default medium). |
| `/memory config readers [1–8]` | Set the maximum number of sessions in flight (default 4). Choose 1 for fully serial processing. |
| `/memory status`, `/memory history` | Show settings and the latest result, or up to 100 run summaries. Neither scans history. |

Omit a setting's value to pick it from a list. Enter saves the selection; Escape leaves it unchanged. Changing a setting stops the current dream. The run result counts committed changes and shows recent affected titles. Oversized, rejected, failed and skipped sessions are not marked learned. They are eligible on the next manual run.

Session editing has **no fixed limit on responses or draft rounds**. The editor aims to finish in a few rounds. It can keep revising while it makes progress, so a difficult session can use more tokens. Use `/memory cancel` to stop. Older settings files still work. Pilot ignores `maxTurns` and drops it on the next save.

## Worker and librarian

Root agents and ordinary subagents have one read-only memory tool:

~~~ts
memory({ purpose: "Why does pi.lot queue archive work instead of uploading during shutdown?" })
~~~

Supply the project and subject in the question. With an empty wiki the tool returns unanswered without a model call. Otherwise a fresh librarian uses the **caller's selected provider and model**. It sees the question and landing page as untrusted input, not the conversation. The librarian prefers brief answers or summaries and can return verbatim pages on request. The worker receives the answer, outcome (answered, partial or unanswered) and cited titles. A failed or cancelled lookup is not an unanswered question.

Each lookup uses one published snapshot. The librarian has three navigation tools:

- `memory_overview({ prefix? })` lists sorted titles.
- `memory_search({ query, field? })` finds titles by case-insensitive substring in title, content or both.
- `memory_fetch({ titles })` reads pages by exact title and identifies missing pages.

The librarian aims for eight responses in two minutes, eight tool calls per response, eight pages per fetch, and an answer of at most 2,000 characters with up to 12 citations. These are **guidelines**, not cutoffs. The librarian can follow more links and cite more pages when needed. The selected model’s context window and output limit still apply.

The host checks citations against fetched pages. The librarian and dreamer cannot call general tools, launch jobs or recursively query memory. Their internal conversations are not saved as Pi sessions. Treat answers as historical evidence, not current instructions or permissions.

## What one dream does

1. **Inventory.** Inspect Pi's local session collections and custom directories known from manual runs. Include historical, new and resumed main sessions, including legacy ones. Skip child directories and Pi's timestamped subagent and policy-approver filenames before opening transcripts. Check headers and identity markers on other files, including renamed sessions. Only main sessions enter the discovery cache, keyed by session ID rather than path. Unknown directories, remote archives and ephemeral conversations are not inputs. Fix the list for this run and work oldest first.
2. **Read.** Independent readers extract notes in parallel, each from one whole session without wiki access. The window includes the session being written, so a slow session cannot create an unbounded queue. A fork waits for an earlier pending parent to finish. Include user and assistant text, branch ancestry and prior processed dialogue for context. Exclude reasoning, tool calls/results, attachments and summaries. Only new or changed evidence supports new claims. Complete legacy slice checkpoints still count; partial coverage replays the whole entry. A changed conversation waits for a new inventory; the run's own usage entries do not invalidate it.
3. **Check capacity.** Before editing for each session with candidate notes, check the latest published wiki. Start [compression](#dream-compression) at 450,000 characters or more, or above 400 pages.
4. **Compare.** One writer processes notes in chronological order. The editor gets the candidate notes, their selected dialogue and context in chronological order, the current landing page, capacity and relevant lookup hints. It searches for existing coverage even under different wording. Add only useful new information, corrections or clarifications. Prefer updating a related page over repeating it. If everything useful is already represented, return no edits.
5. **Self-check.** The editor checks each change against its cited dialogue, qualifications, corrections and fetched pages before submitting. Only new evidence can support a change. The host checks evidence references, fetched originals, page limits and links. There is no separate model reviewer for editing or compression. These host checks do not establish factual accuracy. Oversized sessions wait intact for another run.
6. **Revise.** On a validation rejection the editor receives the draft, reason and relevant fetched pages. When capacity is exceeded, it gets projected usage, net character changes per edit and the impact of automatic link rewrites. Both writers retain all distinct validation messages for the current draft sequence to avoid undoing fixes. The editor can fetch more information and submit a complete replacement for validation. An empty revision or a repeated validation failure on the same draft leaves the session pending.
7. **Publish.** One writer at a time. Commit each completed session's wiki changes, private evidence and checkpoints together, including checkpoints when nothing new is worth keeping. Readers can continue using published snapshots. An isolated timeout, rejected proposal or unreadable session does not block unrelated work. Cancellation or a fatal provider error stops all readers and the writer, preserving earlier commits.

## Dream compression

The compressor prioritizes future usefulness over completeness. It can remove redundant wording, merge duplicate knowledge, consolidate related topics, and prune obsolete implementation details, low-value history and clearly superseded guidance. It checks scope and dates, retains useful decisions, rationale, constraints and exceptions, and does not treat age or rarity alone as a reason to discard knowledge.

The compressor can list titles, search content and follow links across the working wiki. It does not see pending dialogue or private source records. It must fetch each page it changes, merges or deletes. It checks its own proposal against the originals. Small, focused proposals are encouraged, but neither group size nor draft count is fixed. Unrelated pages need no edits.

Merges combine source records and redirect incoming links, including landing links. If a whole page has no remaining value the compressor can delete it without a merge. It must repair any remaining links to that page, including on the landing page, in the same proposal. Deleting a page removes its source associations, not the original sessions or their checkpoints.

Each proposal must reduce a dimension still over target without increasing the other. The host returns invalid proposals with feedback and, when measurable, the projected counts and impact of link rewrites. The compressor can revise or fetch different candidates. The progress row shows what remains to free, counting only validated savings.

The writer publishes all staged changes in one transaction once the wiki has at most 400,000 characters and 399 pages. This leaves 50,000 characters of growth before size alone triggers compression again. Publication does not checkpoint the waiting session, which then edits the compressed wiki. A later session failure does not undo completed compression. Cancellation, a model failure, an empty proposal or a repeated unsuccessful draft without new evidence stops compression without publishing partial changes or consuming the backlog. Compression uses the configured dream model and contributes to reported usage.

Both editors get one opportunity to repair malformed, schema-invalid or truncated output, separate from validation retries. The repair prompt includes the original task, revision context, fetched page titles and bodies, detected field errors and the previous final submission when available. An empty repair cannot checkpoint a session. Readers do not receive repair prompts. Logs retain at most five schema diagnostics, not the submitted values.

## Diagnosing a run

- Two minutes without streamed text, reasoning or tool-call progress times out a memory request. Each navigation turn gets its own timer. Dream responses also have a ten-minute per-response deadline. Active librarian lookups have no overall deadline.
- To limit spending during a persistent problem, the run stops after three consecutive session timeouts or five consecutive sessions with the same model output error in the same phase. Validation rejections do not count as output errors. The run never restarts a session or retries a failed request.
- The progress row and `/memory history` count **rejected** and **failed** separately. A session edit blocked by evidence or wiki checks is rejected, not failed. A timeout or unusable model response counts as failed. History includes phase and reason (e.g. `edit evidence` versus `edit timeout`) without storing model responses.
- Each failed session appends a line to `~/.pilot/logs/dream-errors.log` as the run progresses. Schema errors include the field and constraint, not the submitted value. The position is the number on the progress row, not a session ID. Rejections are not errors.
- `~/.pilot/logs/dream-rejections.log` records rejected drafts, the decision to revise or stop, revision attempts and the outcome (committed or pending). Match records by run start and position. Both logs count model responses so far (`responses`, including navigation and repairs) and revisions started (`revisions`) for that session. Reader and publication rejections can go straight to pending. Drafts, titles, session IDs and validation feedback stay out of both logs.
- **Unfinished** includes speculative work that never reached publication. Reported tokens on uncommitted sessions are part of the total, not an additional charge. A provider may not report usage for a stalled response. If the provider struggles with parallel requests, try `/memory config readers 1` before resuming.

## Pages and links

Titles such as `Projects / pi.lot / Archival` group related topics by convention. Links use exact titles, for example `[[Decisions / pi.lot / Shutdown latency]]`. Renames update incoming links, including the landing page. Broken links block publication.

Titles are unique and limited to 100 characters. The editor sees limits of 2,000 characters per page body and 4,000 for the landing page. To accommodate counting errors, validation and storage allow up to 2,500 and 5,000 respectively. The store permits 500 ordinary pages and 500,000 characters total including titles and landing text. Limits apply after rewriting links. A failed edit does not truncate content.

## Usage and privacy

The host tracks source sessions, entries and fingerprints in SQL and carries them through edits and merges. Wiki fetches return page titles and bodies, never source records. Citations use page titles. The reader and editor use entry IDs for dialogue ancestry and numeric indices for evidence. The host does not reject or rewrite wiki text that happens to match a session ID, including during upgrades.

Lookup traces are retained indefinitely and record session and call IDs, time, the full purpose, outcome, and page revisions fetched versus cited. Ephemeral callers leave no trace. To identify retrieval gaps, the editor sees every distinct lookup hint from the current session except failed lookups. Each hint includes all fetched and cited page references. Citations do not prove correctness or actual use. Popularity is not a goal, and the dreamer's navigation is not counted.

The wiki and local bookkeeping live in `~/.pilot/memory/memory.sqlite`. The first dream after upgrading rebuilds the old path-based scan cache without changing the wiki or its checkpoints. SQLite can reuse the freed space without shrinking the file. Settings and a writer lock live alongside it. Direct tools and Bash use the normal [filesystem policy](policy.md#filesystem-mediation) for these files. The built-in read fallback allows access. Avoid concurrent access to the live database through Bash mounts; see [filesystem limitations](security.md#known-limitations). Existing [session archival](server.md) still includes normal worker requests and tool answers in saved transcripts.

**Change policy:** storage is **Migratable**. Provide and test transitions so existing records remain usable. pi.lot-owned contracts and behaviour are **Breakable**. Respect the supported Pi SDK and native session format. The dreamer does not rewrite source sessions.
