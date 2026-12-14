# Long-term memory

[Documentation index](README.md)

One local wiki serves every project and pi.lot process using the same home directory. Lookup is off by default. **Only a user can start a dream. Each run needs separate confirmation.** Nothing scans or processes history at startup, on exit, on a timer or in response to a lookup. There is no pi.server dependency or memory sync.

## First use

After updating an existing checkout, rebuild native helpers (`npm run build:native`) and restart Pi. The Bash filesystem helper must understand the private memory directory.

1. Open `/memory`. You can write pages without a model. Choose **on** to allow worker lookups.
2. Open `/dreaming` in the terminal and choose a model independently of the working agent.
3. Choose **run**. Review the provider, reasoning level and turn budget. **Process history once** authorizes one batch, not the entire backlog. Cancel is the default.
4. Review the result with `/dreaming history` or browse the wiki. Repeat the run when you want to process more.

Local storage does **not** mean local inference. The caller's model provider can receive wiki content on lookup. The dream model provider may receive private session dialogue, project paths, wiki material and recent lookup purposes from any project. Both operations may incur charges. Use providers and sessions appropriate for that scope. Do not assume automatic secret redaction.

## Controls

| Command | Effect |
| --- | --- |
| `/memory on`, `/memory off` | Enable or disable worker lookup across local projects. Turning it off keeps the wiki and prevents new dreams. |
| `/memory browse`, `/memory search [text]` | Select a page to view, edit, rename or delete. Search matches literal text in titles or bodies. |
| `/memory new [title]`, `/memory landing` | Write a page or the librarian's starting map. |
| `/memory view`, `/memory edit`, `/memory rename`, `/memory delete` | Optionally append an exact title to skip page selection. |
| `/dreaming model [provider/model]` | Choose an available model. There is no silent fallback. |
| `/dreaming level` | Choose low, medium (default) or high reasoning. |
| `/dreaming budget [2–32]` | Cap model responses per run, including review and final answers (default 8). Not a currency limit. |
| `/dreaming run` | Confirm one run in the interactive terminal. Requires lookup enabled and a model selected. |
| `/memory status`, `/dreaming status`, `/dreaming history` | Show status or the last 100 run summaries. Pending counts reflect a completed scan, not a live estimate. |

Bare commands open their menus in the terminal and report status elsewhere. Editing a page publishes against the wiki revision you viewed. If it changed meanwhile, reopen it. Deleting a page does not erase the underlying sessions or suppress future mentions of that subject.

## Worker and librarian

Root agents and ordinary subagents can call one read-only tool:

~~~ts
memory({ purpose: "Why does pi.lot queue archive work instead of uploading during shutdown?" })
~~~

Supply the project and subject in the question. A fresh librarian uses the **caller's selected provider and model**. It sees the question and a clearly marked, untrusted landing page, not the conversation. The worker receives a short answer, outcome (answered, partial or unanswered) and cited titles. A failed or cancelled lookup is not an unanswered question. Nothing from the wiki is injected into the worker's prompt automatically.

Each lookup uses a single published snapshot. The librarian has at most eight model responses and only three navigation tools:

- `memory_overview({ prefix? })` lists sorted titles.
- `memory_search({ query, field? })` finds titles by case-insensitive substring in title, content or both.
- `memory_fetch({ titles })` reads up to eight exact titles and identifies missing pages.

The host validates citations against fetched pages. The librarian and dreamer cannot call general tools, launch jobs, change their instructions or recursively query memory. Their internal model conversations are not saved as Pi sessions. Treat answers as historical evidence, not current instructions or permissions.

## Pages and links

Use titles like `Projects / pi.lot / Archival` for related topics. The separator is a convention, not a directory. Link to `[[Decisions / pi.lot / Shutdown latency]]` by exact title. Renames update incoming links, including the landing page. Broken links block publication. Remove incoming links before deleting a page.

Titles are unique and limited to 100 characters. Bodies hold up to 2,000 characters, the landing page 4,000. The store permits 500 ordinary pages and 500,000 characters total including titles and landing text. Limits are enforced on the resulting wiki, including rewritten links. A failed edit does not truncate content.

## What one dream does

1. **Discover.** All discoverable saved main sessions are eligible, regardless of age or project. The scanner considers Pi's default session collections and custom directories known from manual runs. Arbitrary unknown directories and remote archives are not searched. Legacy child markers and bound session identities exclude subagents and policy reviewers. Ephemeral sessions leave no input file.
2. **Select.** Read user and assistant dialogue, including alternate branches with parent context. Exclude reasoning, tool calls/results, attachments and summaries. Skip ambiguous, invalid, changing or oversized records rather than checkpointing a partial file. One batch contains up to 128 dialogue slices and 32,000 characters. Long entries are split. Session ID, entry ID and content fingerprints track processed slices across edits, resumes and retries.
3. **Edit.** Extract useful knowledge, distinguish current guidance from history, preserve uncommon decisions and their rationale, and maintain the landing page. The editor must fetch existing pages before changing them. It can supply references to the batch's evidence, not arbitrary source paths. With no pending dialogue, a manual run can still consolidate an existing wiki.
4. **Review.** At four or more turns, reserve one third (rounded down) for an independent review when edits are proposed. Smaller budgets combine the work in one round. The host checks limits and links regardless. Each agent round has a two-minute deadline; the overall run has a ten-minute cancellation timer including scanning.
5. **Publish.** Only one dream can run per wiki. Lookup remains available. Pages, evidence, processing checkpoints and the success record commit together, including checkpoints for batches with no edits. Failure, cancellation, stale writes or rejected review leave evidence eligible for retry. A scan index and short failure report can remain.

## Usage and privacy

Up to 500 lookup traces record session and call IDs, time, a bounded purpose, outcome, and page IDs and revisions fetched versus cited. Ephemeral callers leave no trace. A citation does not prove that the worker used a page correctly. The dreamer receives recent hints, not a popularity objective. Its own navigation is not counted. It can keep editorial notes under the normal page limits, but neither a note nor a lookup can schedule work.

The wiki and local bookkeeping live in `~/.pilot/memory/memory.sqlite`. Settings and a writer lock live alongside it. Pilot's mediated file tools and Bash deny ordinary agent access to the private tree. This is not isolation from other host processes, trusted extensions or external MCP tools. See [policy](policy.md#filesystem-mediation) and [security](security.md). Existing [session archival](server.md) still includes normal worker requests and tool answers in saved transcripts.

**Change policy:** storage is **Migratable**. Provide and test transitions so existing records remain usable. pi.lot-owned contracts and behaviour are **Breakable**. Respect the supported Pi SDK and native session format. The dreamer does not rewrite source sessions.
