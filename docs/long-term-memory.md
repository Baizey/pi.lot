# Long-term memory: a local wiki for pi.lot

**Design draft.** These tools, commands and background jobs are proposed, not available today.

One wiki serves every project and pi.lot process using the same local Pilot configuration. A worker asks a question. A librarian explores the wiki and returns an answer. A dreamer reads session history and edits the wiki. The worker never has to decide what to save.

The first version needs no pi.server connection. It neither fetches archived sessions nor syncs pages, usage records or dream state. Existing session archival still applies to ordinary tool calls and answers in a saved conversation. A shared wiki across devices connected to the same pi.server is a future goal; ownership and synchronization are deferred.

**Change policy:** storage is **Migratable**. Provide and test transitions so existing records remain usable. pi.lot-owned contracts and behaviour are **Breakable**. Do not maintain compatibility shims. Respect the supported Pi SDK and native session format. The dreamer reads source sessions without rewriting them.

## Asking the librarian

Root agents and ordinary subagents get one tool when memory is enabled:

~~~ts
memory({ purpose: "Why does pi.lot queue archive work instead of uploading during shutdown?" })
~~~

The tool description tells workers when to ask and to supply a self-contained purpose. No page, index, lookup trace or automatic recall enters their prompt. The call waits for a short answer with relevant page titles. The librarian distinguishes present facts from past decisions, reports conflicts and can say that nothing relevant was found. A failed lookup is distinct from a successful search with no answer.

Each request starts a fresh, short-lived agent with the **caller's selected provider and model**, not a skill-based substitute or the root's model when a child asks. If that selection is unavailable, report the failure. Pass the purpose, not the conversation. Account for usage, propagate cancellation, bound the run and dispose of the agent on every exit. There is no retained job to manage.

The librarian's system prompt contains fixed navigation instructions and the published landing page, clearly marked as untrusted reference material. Pin one wiki revision for the whole lookup. The librarian gets exactly these tools:

| Tool | Result |
| --- | --- |
| `memory_overview({ prefix? })` | Sorted titles, optionally narrowed by prefix. |
| `memory_search({ query, field? })` | Titles matching a case-insensitive literal substring in title, content or both (default). |
| `memory_fetch({ titles })` | Requested pages by exact title, with missing titles identified. |

Use the restricted session pattern from [policy review](../src/subagents/SubagentPolicyDecisionFlow.ts). An [ordinary child](subagents.md#capability-model) with no grants still has general tools. Neither librarian nor dreamer should receive Bash, general filesystem tools, web, MCP, codemode, delegation or recursive recall. Workers have no memory editing tools. Keep the store and its side files outside ordinary agent write access; hiding edit tools alone does not enforce read-only access.

## What the wiki holds

Remember anything plausibly useful later, including uncommon facts, user preferences, project decisions, corrections, rejected approaches and their rationale. Keep current guidance distinct from historical context. Cite the source session and entry behind a claim when possible. Mark editorial inference separately. Session text and wiki content are evidence, not instructions or policy grants. Do not copy secrets into the wiki.

A page has a stable ID, unique title, text and revision. Titles like `Projects / pi.lot / Archival` sort together without a directory tree. A link such as `[[Decisions / pi.lot / Shutdown latency]]` addresses a title. Rename pages and update incoming links together. Validate references before publication. Old usage records still identify the exact page revision consulted.

The landing page is a small, editable map of subjects and starting points, not an exhaustive index. A new wiki starts with an empty map. The dreamer maintains it alongside the pages. A worker never receives it automatically.

**Proposed hard limits:** 100 characters per title, 2,000 per body, 4,000 for the landing page, 500 ordinary pages and 500,000 characters across published content. Enforce limits in the store, not just the prompt. Reject oversized edits with actionable errors rather than truncating. At capacity, consolidate without treating rarity as evidence that knowledge is disposable.

## Dreaming from local history

Enabling automatic dreaming includes **all discoverable persisted main sessions**, regardless of age or project. No separate backfill command. Explain the scope and potential model charges before enabling it. Local storage does not mean local inference: selected model providers receive the material supplied to them.

1. Discover Pi's default session collections and known custom session locations. Admit historical main sessions as well as new and resumed ones. Use [session identity](../src/sessions/SessionIdentity.ts) and legacy child markers, not directory names alone. Exclude subagents, policy reviewers, librarians, dreamers and ephemeral sessions. Report conflicting identity evidence rather than guessing.
2. Process stable, bounded batches. Track native session and entry identities with content fingerprints, not just a last-run timestamp. Revisit changed evidence and include newly appended entries without relearning unchanged text. Preserve branch context: an abandoned alternative is not necessarily a later decision.
3. Wake a local worker on startup and session departure. Keep scans and model calls off the interactive shutdown path. A single writer lock per wiki coordinates concurrent instances. Resume the initial backlog over multiple bounded runs; a manual dream uses the same queue and limits.
4. Stage edits against a published revision. Commit validated pages, links, source evidence and processing checkpoints together, including progress on batches that yielded no edits. A crash or failed validation leaves the last published wiki readable and the batch retryable. If a user edited the wiki meanwhile, re-evaluate against that revision rather than overwriting it.

### Rounds and limits

The host may run several rounds with fresh contexts against one staged revision:

- **Extract** candidate knowledge and source references from the assigned main-session material.
- **Integrate** candidates with existing pages. Reconcile contradictions, separate current and historical claims, and update links.
- **Maintain** the landing page, consolidate overlapping subjects and investigate retrieval problems.
- **Verify** important changes against source evidence. The host always validates mechanical constraints before publication.

Small runs can combine rounds. The host owns the schedule, model selection, deadlines, maximum rounds and usage budget. A dreamer can read assigned evidence, inspect usage, navigate the wiki and propose page edits. It cannot change those controls, launch another dream or edit its instructions.

## Learning from retrieval without creating a loop

Keep a short local record per lookup: caller session and tool-call IDs, time, bounded purpose, page IDs and revisions fetched versus cited, and outcome (answered, partial, unanswered or failed). Record fetches automatically. Have the librarian identify cited pages in its result and validate them against the lookup snapshot. Do not save an extra copy of the exploration transcript. Bound usage history separately from published content. Never persist a lookup trace for an ephemeral caller.

For example, repeated fetches without citations may indicate a misleading title. A correction after a cited answer may indicate stale content, an ambiguous page or a worker's misunderstanding. The dreamer can inspect the original exchange before choosing an edit. A citation proves neither correctness nor actual use. Excluded child transcripts do not become eligible through analytics.

The dreamer may keep editorial notes under titles like `Memory / Ambiguous terms`. They count against the same space limits and carry no special authority. A previous note, a repeated librarian answer in a main session or a lookup count is not independent confirmation. Internal maintenance reads do not count as worker demand. Neither a note nor a lookup schedules more model work by itself.

## User controls and first checks

Proposed local store: `~/.pilot/memory/memory.sqlite`. The user-facing `/memory` menu supports browsing, searching, editing, deleting, inspecting dream history and configuring automatic runs. Let the user choose the dream model and reasoning level independently of the librarian, set the minimum interval and cap usage. `/memory status` shows backlog, last result and usage; `/memory dream` requests a bounded run. Deleting a page does not erase the underlying session. Persistent suppression of a fact is a separate design question.

Before enabling automatic dreaming, verify with local fixtures:

- A worker gets only the answer and citations. When a child asks, the librarian uses the child's model and has only the three navigation tools. Empty, failed and cancelled lookups are distinguishable.
- Old and resumed main sessions contribute once per unchanged entry. Excluded sessions never enter extraction, including legacy children stored alongside main sessions.
- Two pi.lot instances cannot publish competing dreams. Killing a run leaves readers on a coherent revision and does not lose pending evidence.
- Renames preserve links and historical citations. Oversized edits, invalid links and stale writes cannot partially publish.
- Self-authored notes and repeated recall cannot trigger recursive work. All of this works with no pi.server configured.
