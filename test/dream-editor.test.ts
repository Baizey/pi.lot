import assert from "node:assert/strict";
import test from "node:test";
import {
    createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, type ExtensionContext, type UsageRecord} from "@earendil-works/pi-coding-agent";
import {DreamSubmissionFailure} from "../src/memory/DreamAgent.js";
import {DreamEditor, DreamRejected, type DraftEvent} from "../src/memory/DreamEditor.js";
import {SessionTooLarge} from "../src/memory/MemoryAgent.js";
import type {Evidence} from "../src/memory/MemoryHistory.js";
import type {Lookup, Snapshot, Source} from "../src/memory/MemoryStore.js";

const prior = {sessionId: "private-past-session", entryId: "prior", fingerprint: "old"};
const page = {id: "1:1", title: "Project / Shutdown", content: "Wait for uploads.", revision: 1};
const snapshot = {revision: 1, landing: `[[${page.title}]]`, pages: [page]};
const entries: Evidence[] = [
    "[active] user parent=root\nWait for uploads.",
    "[active] assistant parent=e0\nMemory says the user always waits.",
    "[alternate] user parent=e0\nUnrelated branch detail",
    "[active] user parent=e1\nCorrection: queue them instead; shutdown must be fast.",
].map((text, index) => ({
    text, processed: index === 0,
    source: {sessionId: "private-main-session", entryId: `e${index}`, fingerprint: `fingerprint-${index}`},
}));
const candidates = {observations: [{note: "Prefer queued uploads for low latency.", evidence: [3], context: [0, 1]}]};
const put = {kind: "put", original: page.title, title: page.title, content: "Now queue uploads for fast shutdown.", evidence: [3]};
const edit = {edits: [put]};
const fetchPage = {type: "toolCall", id: "fetch", name: "memory_fetch", arguments: {titles: [page.title]}} as const;

function veto(reason: string, fix = "Correct the claim.") {
    return {accept: false, issues: [{edit: 0, reason, problem: "Unsupported scope", basis: "Entry 3 addresses shutdown only.", fix}]};
}

test("corrects a fetched page with fresh evidence and independently reviews even dialogue omitted by extraction", async () => {
    const f = await fixture([candidates, fetchPage, edit, {accept: true}]);
    const {reading, write} = await f.extract();
    assert.deepEqual(reading, {entries, ...candidates});
    assert.equal(f.requests.length, 1);
    assert.equal(f.usage.length, 1);
    const lookup: Lookup = {sessionId: entries[0].source.sessionId, callId: "private-call", purpose: "shutdown latency?",
        time: 1, fetched: [{id: page.id, revision: 1}], cited: [], outcome: "partial"};
    const changes = await write(snapshot, [lookup, lookup,
        {...lookup, outcome: "answered", purpose: "popular", cited: lookup.fetched}]);
    assert.deepEqual(changes, [{kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]}]);
    assert.equal(f.usage.length, 4);
    const [read, editor, afterFetch, review] = f.requests;
    assert.deepEqual(getCurrentTools(read.messages), []);
    assert.deepEqual(prompt(read).evidence, entries.map(({source, text, processed}, index) => ({index, entry: source.entryId, text, processed})));
    assert.doesNotMatch(JSON.stringify(read.messages), /private-|popular|shutdown latency\?/);
    const ref = {title: page.title, revision: 1, currentRevision: 1};
    const used = snapshot.landing.length + page.title.length + page.content.length;
    assert.deepEqual(prompt(editor), {...candidates, draftRound: 1, landing: snapshot.landing, capacity: {
        pages: {used: 1, limit: 500, remaining: 499, overBy: 0},
        characters: {used, limit: 500000, remaining: 500000 - used, overBy: 0},
    }, lookupHints: [
        {purpose: lookup.purpose, outcome: "partial", fetched: [ref], cited: []},
        {purpose: "popular", outcome: "answered", fetched: [ref], cited: [ref]},
    ]});
    assert.doesNotMatch(JSON.stringify(editor.messages), /private-|Unrelated branch/);
    assert.match(JSON.stringify(afterFetch.messages.at(-1)), /private-past-session/);
    assert.deepEqual(getCurrentTools(review.messages), []);
    assert.deepEqual(prompt(review).evidence, prompt(read).evidence);
    assert.deepEqual(prompt(review).priorPages, [{title: page.title, content: page.content}]);
    assert.doesNotMatch(JSON.stringify(review.messages), /private-|Prefer queued/);
    assert.doesNotMatch(f.progress.join(" "), /private-|uploads|latency/);
});

test("merges retain all distinct inherited SQL sources, not just the visible source sessions", async () => {
    const other = {...page, id: "1:2", title: "Project / Uploads"};
    const old = Array.from({length: 70}, (_, index) => ({...prior, entryId: `source-${index}`}));
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: [page.title, other.title]}},
        {edits: [{...put, merge: [other.title]}]}, {accept: true}]);
    const {write} = await f.extract();
    const changes = await write({...snapshot, pages: [page, other]}, [],
        id => id === page.id ? old : [old[0], prior]);
    assert.deepEqual(changes, [
        {kind: "delete", id: other.id},
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [...old, prior, entries[3].source]},
    ]);
});

test("no pending evidence costs nothing, no observations stop after one response and no edits skip review", async () => {
    const f = await fixture([{observations: []}, candidates, {edits: []}]);
    assert.deepEqual(await f.propose([entries[0]]), []);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await f.propose(), []);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await f.propose(), []);
    assert.equal(f.requests.length, 3);
});

test("empty wikis offer no navigation; safe reason codes distinguish phases and review decisions", async () => {
    const f = await fixture([
        {observations: [{note: "bad", evidence: [0]}]},
        {observations: false},
        candidates, {edits: [{kind: "put", title: "A", content: "Fact", evidence: [3]}]}, veto("stale"), {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [2]}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, content: "See [[Not found]]"}]}, {edits: []},
    ]);
    await assert.rejects(f.extract(), {reason: "read evidence"});
    await assert.rejects(f.extract(), {reason: "read schema"});
    const {write} = await f.extract();
    await assert.rejects(write({revision: 0, landing: "", pages: []}), {reason: "review stale"});
    assert.deepEqual(getCurrentTools(f.requests[3].messages), []);
    await assert.rejects(f.propose(), {reason: "edit evidence"});
    await assert.rejects(f.propose(), {reason: "edit validation"});
});

test("unread, ungrounded, stale, unrelated, broken and review-rejected proposals cannot publish", async () => {
    const f = await fixture([
        {observations: [{note: "already processed", evidence: [0]}]},
        {observations: [{note: "missing", evidence: [99]}]},
        candidates, {...fetchPage, name: "memory_overview", arguments: {}}, edit, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: []}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [1]}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [2]}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, content: "See [[Missing]]"}]}, {edits: []},
        candidates, fetchPage, edit, veto("other"), {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [0]}]}, {edits: []},
    ]);
    for (let i = 0; i < 2; i++) await assert.rejects(f.extract(), DreamRejected);
    await assert.rejects(f.propose(), {reason: "edit unread page"});
    await assert.rejects(f.propose(), DreamSubmissionFailure); // Empty evidence violates the response schema.
    for (const reason of ["edit evidence", "edit evidence", "edit validation", "review other", "edit evidence"]) {
        await assert.rejects(f.propose(), {reason});
    }
});

test("a malformed session draft gets its failed field and full task back, without affecting independent review", async () => {
    const invalid = {edits: Array.from({length: 7}, () => ({...put, evidence: []}))};
    const f = await fixture([candidates, fetchPage, invalid, edit, {accept: true}]);
    assert.equal((await f.propose()).length, 1);
    const retry = prompt(f.requests[3]);
    assert.deepEqual(retry.observations, candidates.observations);
    assert.equal(retry.submissionRepair.reason, "schema");
    assert.deepEqual(JSON.parse(retry.submissionRepair.previousOutput), invalid);
    assert.equal(retry.submissionRepair.issues.length, 7);
    assert.match(retry.submissionRepair.issues.join(" "), /edits\/6\/evidence minItems 1/);
    assert.doesNotMatch(JSON.stringify(f.requests[4]), /submissionRepair|previousOutput|minItems 1/);
});

test("a broken link goes back to the editor with validation details before independent review", async () => {
    const broken = {edits: [{...put, content: "See [[Missing uploads]]"}]};
    const f = await fixture([candidates, fetchPage, broken, edit, {accept: true}]);
    assert.deepEqual(await f.propose(), [
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]},
    ]);
    assert.equal(f.usage.length, 5);
    const retry = f.requests[3];
    const {revision} = prompt(retry);
    assert.deepEqual(revision.edits, broken.edits);
    assert.equal(revision.reason, "edit validation");
    assert.match(revision.feedback, /broken link.*Missing uploads/i);
    assert.doesNotMatch(JSON.stringify(retry.messages.filter(message => message.role === "system")), /Missing uploads/);
    assert.ok(getCurrentTools(retry.messages).some(tool => tool.name === "memory_search"));
    assert.deepEqual(prompt(f.requests[4]).edits, edit.edits);
});

test("review feedback revises a once-fetched page and a fresh reviewer checks the original evidence", async () => {
    const unsupported = {edits: [{...put, content: "Always queue uploads across all projects."}]};
    const feedback = "Remove the unsupported cross-project claim.";
    const f = await fixture([candidates, fetchPage, unsupported, veto("unsupported", feedback),
        edit, {accept: true}]);
    assert.deepEqual(await f.propose(), [
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]},
    ]);
    assert.equal(f.usage.length, 6);
    const [read, , , firstReview, retry, secondReview] = f.requests;
    const pages = [{title: page.title, content: page.content}];
    const revision = prompt(retry).revision;
    assert.deepEqual(revision.edits, unsupported.edits);
    assert.equal(revision.reason, "review unsupported");
    assert.deepEqual(revision.feedback, [{...veto("unsupported", feedback).issues[0], page: page.title}]);
    assert.deepEqual(revision.pages, pages);
    assert.deepEqual(prompt(retry).observations, candidates.observations);
    assert.ok(getCurrentTools(retry.messages).some(tool => tool.name === "memory_fetch"));
    assert.doesNotMatch(JSON.stringify(retry.messages.filter(message => message.role !== "user")), /cross-project claim|private-/);
    for (const [review, proposal] of [[firstReview, unsupported], [secondReview, edit]] as const) {
        assert.deepEqual(getCurrentTools(review.messages), []);
        assert.deepEqual(prompt(review), {evidence: prompt(read).evidence, edits: proposal.edits,
            priorLanding: snapshot.landing, priorPages: pages});
        assert.doesNotMatch(JSON.stringify(review.messages), /cross-project claim|private-|Prefer queued/);
    }
    assert.doesNotMatch(JSON.stringify(secondReview.messages), /Always queue uploads/);
    assert.doesNotMatch(f.progress.join(" "), /cross-project claim/);
});

test("wiki overflow, loss veto and renewed overflow retain both constraints until an independent review passes", async () => {
    const original = {...page, title: "A", content: "Keep retries. Wait for uploads."};
    const landing = "[[A]]";
    const filler = Array.from({length: 200}, (_, i) => {
        const title = "Spare " + i;
        const size = 2500 - title.length - (i ? 0 : 1 + original.title.length + landing.length + original.content.length);
        return {...page, title, id: String(i), content: landing.padEnd(size, ".")};
    });
    const draft = (content: string) => ({edits: [{...put, original: "A", title: "A🌕", content}]});
    const cut = (content: string) => ({edits: [{...put, original: "A", title: "A", content}]});
    const issue = {edit: 0, reason: "loss", problem: "Retry policy lost", basis: "A requires retries.", fix: "Retain retries."};
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: ["A"]}}, draft(original.content),
        cut("Queue uploads."), {accept: false, issues: [issue]}, draft("Queue uploads. Keep retries."),
        cut("Queue uploads. Keep retries."), {accept: true}]);
    const {write} = await f.extract();
    assert.equal((await write({revision: 1, landing, pages: [original, ...filler]})).length, 1);
    const drafts = f.requests.map(prompt).filter(input => input.observations && input.revision);
    assert.equal(drafts.length, 3);
    const [first, second, third] = drafts.map(d => d.revision);
    assert.equal(drafts[0].capacity.characters.remaining, 1);
    // One extra code point in the title, landing and 200 rewritten incoming links.
    assert.deepEqual(first.projected.characters, {used: 500201, limit: 500000, remaining: 0, overBy: 201});
    assert.deepEqual(first.characterDelta, {byEdit: [1], linkRewrites: 201});
    assert.match(first.feedback, /at least 201 characters/);
    assert.equal(first.rule, "wiki length");
    assert.equal(second.projected.characters.remaining, 1 + original.content.length - "Queue uploads.".length);
    assert.deepEqual(second.feedback, [{...issue, page: "A"}]);
    assert.equal(third.earlierChecks[0].rule, "wiki length");
    assert.equal(third.earlierChecks[0].feedback, first.feedback);
    assert.equal(third.rule, "wiki length");
    assert.deepEqual(third.earlierFindings, second.feedback);
    assert.deepEqual(third.pages, [{title: "A", content: original.content}]);
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /Retry policy lost|overBy|earlierFindings/);
    assert.doesNotMatch(JSON.stringify(f.events), /Retry policy lost|A🌕|Retain retries/);
});

test("one review reports multiple repairs, with distinct landing and merge budgets", async () => {
    const other = {...page, id: "1:2", title: "Uploads", content: "Keep retries."};
    const landing = {kind: "landing", content: "🌕"};
    const merged = {...put, merge: [other.title]};
    const issues = [
        {edit: 1, reason: "loss", problem: "Retry policy lost", basis: other.content, fix: "Keep retries."},
        {edit: 0, reason: "loss", problem: "Lost link", basis: snapshot.landing, fix: "Keep the navigation link."},
    ];
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: [page.title, other.title]}},
        {edits: [landing, merged]}, {accept: false, issues}, {edits: []}]);
    const {write} = await f.extract();
    await assert.rejects(write({...snapshot, pages: [page, other]}), {reason: "review loss"});
    const {revision} = prompt(f.requests.at(-1)!);
    assert.deepEqual(revision.feedback, [{...issues[0], page: page.title}, {...issues[1], page: "Landing page"}]);
    assert.deepEqual(revision.characterDelta, {
        byEdit: [1 - snapshot.landing.length, put.content.length - page.content.length - other.title.length - other.content.length],
        linkRewrites: 0,
    });
});

test("a veto needs an actionable finding for an actual edit", async () => {
    const issue = veto("loss").issues[0];
    for (const issues of [[], [{...issue, edit: 1}], [{...issue, basis: " "}], [{...issue, fix: ""}]]) {
        const f = await fixture([candidates, fetchPage, edit, {accept: false, issues}]);
        await assert.rejects(f.propose(), {reason: "review schema"});
        assert.deepEqual(f.events, []);
    }
});

test("an unread page must be fetched on revision before the editor can resubmit it", async () => {
    const f = await fixture([candidates, edit, fetchPage, edit, {accept: true}]);
    assert.deepEqual(await f.propose(), [
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]},
    ]);
    const retry = f.requests[2];
    assert.equal(prompt(retry).revision.reason, "edit unread page");
    assert.deepEqual(prompt(retry).revision.pages, []);
    assert.ok(getCurrentTools(retry.messages).some(tool => tool.name === "memory_fetch"));
    assert.match(JSON.stringify(f.requests[3].messages), /private-past-session/);
    assert.deepEqual(prompt(f.requests[4]).edits, edit.edits);
});

test("each newly fetched page advances validation of the same merge", async () => {
    const other = {...page, id: "1:2", title: "Project / Uploads"};
    const merge = {edits: [{...put, merge: [other.title]}]};
    const fetchOther = {...fetchPage, arguments: {titles: [other.title]}};
    const f = await fixture([candidates, merge, fetchPage, merge, fetchOther, merge, {accept: true}]);
    const {write} = await f.extract();
    const changes = await write({...snapshot, pages: [page, other]});
    assert.deepEqual(changes.map(change => change.kind), ["delete", "put"]);
    assert.deepEqual(prompt(f.requests.at(-1)!).edits, merge.edits);
});

test("lookups do not advance draft rounds and every replacement receives fresh review", async () => {
    const searches = Array.from({length: 9}, (_, i) => ({
        type: "toolCall", id: `search-${i}`, name: "memory_search", arguments: {query: `topic ${i}`},
    }));
    const unsupported = {edits: [{...put, content: "Queue everything."}]};
    const stale = {edits: [{...put, content: "Still waiting for uploads."}]};
    const f = await fixture([candidates, ...searches, fetchPage, unsupported, veto("unsupported"),
        stale, veto("stale"), edit, {accept: true}]);
    assert.equal((await f.propose()).length, 1);
    assert.equal(f.usage.length, 17);
    const drafts = f.requests.filter(request => prompt(request).observations);
    assert.deepEqual(drafts.map(request => prompt(request).draftRound), [...Array(11).fill(1), 2, 3]);
    for (const request of drafts) {
        const system = getCurrentSystemPrompt(request.messages);
        assert.match(system, /few draft rounds/);
        assert.doesNotMatch(system, /at most \d+ model responses|final JSON now/);
    }
    const reviews = f.requests.map(prompt).filter(input => input.edits);
    assert.deepEqual(reviews.map(input => input.edits), [unsupported.edits, stale.edits, edit.edits]);
});

test("the draft round is guidance even beyond the former maximum", async () => {
    const rejected = Array.from({length: 33}, (_, n) => [
        {edits: [{...put, content: `Queue uploads for ${n} days.`}]},
        veto("unsupported", "Remove the unsupported duration."),
    ]).flat();
    const f = await fixture([candidates, fetchPage, ...rejected, edit, {accept: true}]);
    assert.equal((await f.propose()).length, 1);
    assert.equal(prompt(f.requests.at(-2)!).draftRound, 34);
    assert.deepEqual(prompt(f.requests.at(-1)!).edits, edit.edits);
    assert.equal(f.usage.length, 70);
});

test("empty edits after a rejection cannot turn it into a successful no-change checkpoint", async () => {
    const f = await fixture([candidates, fetchPage, edit, veto("loss"), {edits: []}]);
    await assert.rejects(f.propose(), DreamRejected);
    assert.equal(f.requests.length, 5);
    assert.equal(prompt(f.requests[4]).revision.reason, "review loss");
});

test("an unchanged invalid draft leaves the session pending", async () => {
    const invalid = {edits: [{...put, content: "See [[Missing]]"}]};
    const f = await fixture([candidates, fetchPage, invalid, invalid]);
    await assert.rejects(f.propose(), {reason: "edit validation"});
    assert.deepEqual(f.events, [
        {event: "rejected", reason: "edit validation", rule: "broken link", decision: "revise"},
        {event: "revision"},
        {event: "rejected", reason: "edit validation", rule: "broken link", decision: "unchanged draft"},
    ]);
});

test("cycling back to an earlier invalid draft stops even with reordered JSON keys", async () => {
    const a = {...put, content: "See [[Missing A]]"};
    const b = {...put, content: "See [[Missing B]]"};
    const f = await fixture([candidates, fetchPage, {edits: [a]}, {edits: [b]},
        {edits: [Object.fromEntries(Object.entries(a).reverse())]}]);
    await assert.rejects(f.propose(), {reason: "edit validation"});
    assert.equal(f.requests.length, 5);
    assert.deepEqual(f.events.at(-1), {
        event: "rejected", reason: "edit validation", rule: "broken link", decision: "unchanged draft",
    });
});

test("the writer respects cancellation after reading", async () => {
    const f = await fixture([candidates]);
    const controller = new AbortController();
    const {write} = await f.extract(entries, controller.signal);
    controller.abort();
    await assert.rejects(write(), {name: "AbortError"});
    assert.equal(f.requests.length, 1);
});

test("a complete oversized dialogue is deferred before dispatch, and navigation can also exhaust the window", async () => {
    const pages = Array.from({length: 8}, (_, index) => ({...page, title: `Topic ${index}`, id: `${index}`, content: "x".repeat(2000)}));
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: pages.map(item => item.title)}}], 4096);
    await assert.rejects(f.extract([{...entries[0], text: "old ".repeat(9000)}, ...entries.slice(1)]), SessionTooLarge);
    assert.equal(f.requests.length, 0);
    const {write} = await f.extract();
    await assert.rejects(write({...snapshot, landing: "", pages}), SessionTooLarge);
    assert.equal(f.requests.length, 2);
    assert.equal(f.usage.length, 2);
});

test("a dream that fits the prompt but lacks room for its structured answer is deferred", async () => {
    const nearFull = await fixture([candidates], 1024);
    await assert.rejects(nearFull.extract(), SessionTooLarge);
    assert.equal(nearFull.requests.length, 0);
    const withRoom = await fixture([candidates], 2048);
    await withRoom.extract();
    assert.equal(withRoom.requests.length, 1);
});

test("provider overflow defers the session but other provider errors remain fatal", async () => {
    const f = await fixture([new Error("prompt is too long"), {truncated: true}, new Error("provider offline")]);
    await assert.rejects(f.propose(), SessionTooLarge);
    await assert.rejects(f.propose(), DreamSubmissionFailure);
    await assert.rejects(f.propose(), /model request failed/);
    assert.equal(f.usage.length, 3);
});

function prompt(context: Context) {
    const user = context.messages.find(message => message.role === "user");
    assert.ok(user && typeof user.content === "string");
    return JSON.parse(user.content);
}

async function fixture(script: object[], contextWindow = 32_768) {
    const runtime = await ModelRuntime.create({modelsPath: null, refreshOnCreate: false, credentials: {
        async read() { return undefined; }, async list() { return []; },
        async modify() { throw new Error("No writes"); }, async delete() { throw new Error("No writes"); },
    }});
    const cost = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0};
    runtime.registerProvider("offline", {
        apiKey: "fixture", baseUrl: "https://offline.invalid", api: "openai-responses",
        models: [{id: "dream", name: "Dream", reasoning: true, input: ["text"], cost, contextWindow, maxTokens: 1024}],
    });
    const registry = new ModelRegistry(runtime);
    const model = registry.find("offline", "dream")!;
    registry.getAvailable = () => [model];
    const requests: Context[] = [];
    const usage: UsageRecord[] = [];
    const progress: string[] = [];
    const events: DraftEvent[] = [];
    registry.streamSimple = (selected, context, options) => {
        assert.equal(selected, model);
        assert.equal(options?.reasoning, "medium");
        const response = script[requests.length];
        assert.ok(response, "unexpected model request");
        requests.push(context);
        const stream = createAssistantMessageEventStream();
        const call = "type" in response && response.type === "toolCall";
        const reason = "truncated" in response ? "length" : call ? "toolUse" : "stop";
        const message: AssistantMessage = {
            role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 0,
            stopReason: response instanceof Error ? "error" : reason,
            content: call ? [response as typeof fetchPage] : [{type: "text", text: JSON.stringify(response)}],
            usage: {input: 10, output: 1, totalTokens: 11, cacheRead: 0, cacheWrite: 0, cost},
        };
        if (response instanceof Error) stream.push({type: "error", reason: "error", error: {...message, errorMessage: response.message}});
        else stream.push({type: "done", reason, message});
        return stream;
    };
    const editor = new DreamEditor();
    const ctx = {modelRegistry: registry} as ExtensionContext;
    const onUsage = (record: UsageRecord) => usage.push(record);
    const extract = async (dialogue = entries, signal = new AbortController().signal) => {
        const settings = {model: "offline/dream", thinking: "medium", readers: 4} as const;
        const reading = await editor.extract(ctx, settings, dialogue, signal, onUsage);
        const write = (wiki: Snapshot = snapshot, hints: Lookup[] = [], sourcesFor: (id: string) => Source[] = () => [prior]) =>
            editor.propose(ctx, settings, wiki, reading, hints, signal, onUsage, {
                report: phase => progress.push(phase), sourcesFor, onDraft: event => events.push(event),
            });
        return {reading, write};
    };
    const propose = async (dialogue = entries) => (await extract(dialogue)).write();
    return {extract, propose, requests, usage, progress, events};
}
