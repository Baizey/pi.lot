import assert from "node:assert/strict";
import test from "node:test";
import {
    contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, type ExtensionContext, type UsageRecord} from "@earendil-works/pi-coding-agent";
import {DraftHistory, DreamSubmissionFailure} from "../src/memory/DreamAgent.js";
import {DreamEditor, DreamRejected, type DraftEvent} from "../src/memory/DreamEditor.js";
import {SessionTooLarge} from "../src/memory/MemoryAgent.js";
import type {Evidence} from "../src/memory/MemoryHistory.js";
import {wikiCapacity, type Lookup, type Snapshot, type Source} from "../src/memory/MemoryStore.js";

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

test("the reader sees the full dialogue; the editor self-checks selected evidence and publishes without a separate review", async () => {
    const f = await fixture([candidates, fetchPage, edit]);
    const {reading, write} = await f.extract();
    assert.deepEqual(reading, {entries, ...candidates});
    assert.equal(f.requests.length, 1);
    assert.equal(f.usage.length, 1);
    const lookup: Lookup = {sessionId: entries[0].source.sessionId, callId: "private-call", purpose: "shutdown latency?",
        time: 1, fetched: [{id: page.id, revision: 1}], cited: [], outcome: "partial"};
    const changes = await write(snapshot, [lookup, lookup,
        {...lookup, outcome: "answered", purpose: "popular", cited: lookup.fetched}]);
    assert.deepEqual(changes, [{kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]}]);
    assert.equal(f.usage.length, 3);
    assert.equal(f.requests.length, 3);
    const [read, editor, afterFetch] = f.requests;
    assert.deepEqual(getCurrentTools(read.messages), []);
    assert.match(getCurrentSystemPrompt(read.messages), /complete chronological dialogue through the last correction/);
    assert.match(getCurrentSystemPrompt(read.messages), /context.*challenge.*processed dialogue/);
    assert.deepEqual(prompt(read).evidence, entries.map(({source, text, processed}, index) => ({index, entry: source.entryId, text, processed})));
    assert.doesNotMatch(JSON.stringify(read.messages), /private-|popular|shutdown latency\?/);
    const ref = {title: page.title, revision: 1, currentRevision: 1};
    const used = snapshot.landing.length + page.title.length + page.content.length;
    const evidence = [0, 1, 3].map(index => prompt(read).evidence[index]);
    assert.deepEqual(prompt(editor), {...candidates, evidence, draftRound: 1, landing: snapshot.landing, capacity: {
        pages: {used: 1, limit: 500, remaining: 499, overBy: 0},
        characters: {used, limit: 500000, remaining: 500000 - used, overBy: 0},
    }, lookupHints: [
        {purpose: lookup.purpose, outcome: "partial", fetched: [ref], cited: []},
        {purpose: "popular", outcome: "answered", fetched: [ref], cited: [ref]},
    ]});
    const system = getCurrentSystemPrompt(editor.messages);
    assert.match(system, /Observations are candidates, not evidence/);
    assert.match(system, /self-check.*cited dialogue.*context.*prior pages/);
    assert.match(system, /user corrections.*preserve useful clarifications.*prior facts/);
    assert.match(system, /processed=true means context only/);
    assert.match(system, /never observation positions, context-only entries or processed dialogue/);
    assert.match(system, /Keep relevant personal context and stated preferences/);
    assert.match(system, /Do not copy credentials/);
    assert.doesNotMatch(system, /check for private data/);
    assert.doesNotMatch(JSON.stringify(editor.messages), /private-|fingerprint-|Unrelated branch/);
    assert.doesNotMatch(JSON.stringify(afterFetch.messages), /private-past-session|sourceSessions|sourceSessionCount/);
    assert.deepEqual(f.progress, ["Editing wiki"]);
});

test("draft history keeps every distinct check across revisions", () => {
    const history = new DraftHistory();
    const checks = Array.from({length: 20}, (_, i) => ({reason: "validation", feedback: String(i)}));
    for (const check of checks) history.remember(check);
    assert.deepEqual(history.snapshot().earlierChecks, checks);
});

test("the editor receives all distinct lookup hints and page references", async () => {
    const f = await fixture([candidates, {edits: []}]);
    const {write} = await f.extract();
    const pages = Array.from({length: 10}, (_, i) => ({...page, id: String(i), title: "Page " + i}));
    const refs = pages.map(({id, revision}) => ({id, revision}));
    const lookups: Lookup[] = pages.map(({title}, i) => ({
        sessionId: entries[0].source.sessionId, callId: String(i), purpose: title, time: i,
        outcome: "answered", fetched: refs, cited: refs,
    }));
    await write({...snapshot, landing: "", pages}, lookups);
    const expected = pages.map(({title, revision}) => ({title, revision, currentRevision: revision}));
    assert.deepEqual(prompt(f.requests[1]).lookupHints, lookups.map(({purpose, outcome}) =>
        ({purpose, outcome, fetched: expected, cited: expected})));
});

test("the reader passes long notes to the editor intact on the first attempt", async () => {
    const observations = [{note: "x".repeat(4096), evidence: [3]}];
    const f = await fixture([{observations}, {edits: []}]);
    await f.propose();
    assert.equal(f.requests.length, 2);
    assert.deepEqual(prompt(f.requests[1]).observations, observations);
});

test("the editor checks existing coverage and can leave an already represented correction alone", async () => {
    const observations = [...candidates.observations, {note: "Reason: fast shutdown.", evidence: [3], context: [0]}];
    const f = await fixture([{observations}, fetchPage, {edits: []}]);
    const {write} = await f.extract();
    assert.deepEqual(await write({...snapshot, pages: [{...page, content: put.content}]}), []);
    const [read, editor, afterFetch] = f.requests;
    const system = getCurrentSystemPrompt(editor.messages);
    assert.match(system, /adds, corrects or clarifies beyond the current wiki/);
    assert.match(system, /fetch relevant pages to check existing coverage/);
    assert.match(system, /Do not rewrite or duplicate existing coverage/);
    assert.match(system, /new reason or exception.*decision is known/);
    assert.match(system, /Return empty edits if everything useful is already represented/);
    assert.deepEqual(prompt(editor).observations, observations);
    assert.deepEqual(prompt(editor).evidence, [0, 1, 3].map(index => prompt(read).evidence[index]));
    assert.ok(JSON.stringify(afterFetch.messages.at(-1)).includes(put.content));
    assert.deepEqual(f.events, []);
});

test("merges retain all distinct inherited SQL sources without sending provenance to the model", async () => {
    const other = {...page, id: "1:2", title: "Project / Uploads"};
    const old = Array.from({length: 70}, (_, index) => ({...prior, entryId: `source-${index}`}));
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: [page.title, other.title]}},
        {edits: [{...put, merge: [other.title]}]}]);
    const {write} = await f.extract();
    const changes = await write({...snapshot, pages: [page, other]}, [],
        id => id === page.id ? old : [old[0], prior]);
    assert.doesNotMatch(JSON.stringify(f.requests), /private-past-session|sourceSessions|sourceSessionCount/);
    assert.deepEqual(changes, [
        {kind: "delete", id: other.id},
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [...old, prior, entries[3].source]},
    ]);
});

test("no pending evidence costs nothing, no observations stop after one response and no edits stop after two", async () => {
    const f = await fixture([{observations: []}, candidates, {edits: []}]);
    assert.deepEqual(await f.propose([entries[0]]), []);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await f.propose(), []);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await f.propose(), []);
    assert.equal(f.requests.length, 3);
});

test("empty wikis offer no navigation but still require a grounded put", async () => {
    const fresh = {kind: "put", title: page.title, content: put.content, evidence: [3]};
    const landing = {kind: "landing", content: snapshot.landing};
    const f = await fixture([candidates, {edits: [landing]}, {edits: [fresh, landing]}]);
    const {write} = await f.extract();
    assert.deepEqual(await write({revision: 0, landing: "", pages: []}), [
        {kind: "put", id: undefined, title: page.title, content: put.content, sources: [entries[3].source]}, landing,
    ]);
    for (const request of f.requests.slice(1)) assert.deepEqual(getCurrentTools(request.messages), []);
    assert.equal(prompt(f.requests[2]).revision.reason, "edit evidence");
});

test("unread, ungrounded, processed, context-only, unrelated, broken and duplicate proposals cannot publish", async () => {
    const f = await fixture([
        {observations: [{note: "already processed", evidence: [0]}]},
        {observations: [{note: "missing", evidence: [99]}]},
        {observations: [{note: "missing context", evidence: [3], context: [99]}]},
        {observations: false},
        candidates, {...fetchPage, name: "memory_overview", arguments: {}}, edit, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: []}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [1]}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [2]}]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, content: "See [[Missing]]"}]}, {edits: []},
        candidates, fetchPage, {edits: [put, put]}, {edits: []},
        candidates, fetchPage, {edits: [{...put, evidence: [0]}]}, {edits: []},
    ]);
    for (let i = 0; i < 3; i++) await assert.rejects(f.extract(), {reason: "read evidence"});
    await assert.rejects(f.extract(), {reason: "read schema"});
    await assert.rejects(f.propose(), {reason: "edit unread page"});
    await assert.rejects(f.propose(), DreamSubmissionFailure); // Empty evidence violates the response schema.
    for (const reason of ["edit evidence", "edit evidence", "edit validation", "edit duplicate", "edit evidence"]) {
        await assert.rejects(f.propose(), {reason});
    }
});

test("a malformed session draft gets its failed fields, observations and original evidence back", async () => {
    const invalid = {edits: Array.from({length: 7}, () => ({...put, evidence: []}))};
    const f = await fixture([candidates, fetchPage, invalid, edit]);
    assert.equal((await f.propose()).length, 1);
    const retry = prompt(f.requests[3]);
    assert.deepEqual(retry.observations, candidates.observations);
    assert.equal(retry.submissionRepair.reason, "schema");
    assert.deepEqual(retry.submissionRepair.pages, [{title: page.title, content: page.content}]);
    assert.doesNotMatch(JSON.stringify(retry.submissionRepair.pages), /private-|sourceSessions/);
    assert.deepEqual(JSON.parse(retry.submissionRepair.previousOutput), invalid);
    assert.equal(retry.submissionRepair.issues.length, 7);
    assert.match(retry.submissionRepair.issues.join(" "), /edits\/6\/evidence minItems 1/);
    assert.deepEqual(retry.evidence, prompt(f.requests[1]).evidence);
});

test("a broken link goes back to the editor with validation details, the fetched page and the same evidence", async () => {
    const broken = {edits: [{...put, content: "See [[Missing uploads]]"}]};
    const f = await fixture([candidates, fetchPage, broken, edit]);
    assert.deepEqual(await f.propose(), [
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]},
    ]);
    assert.equal(f.usage.length, 4);
    const retry = f.requests[3];
    const {revision, observations, evidence} = prompt(retry);
    assert.deepEqual(observations, candidates.observations);
    assert.deepEqual(evidence, prompt(f.requests[1]).evidence);
    assert.deepEqual(revision.pages, [{title: page.title, content: page.content}]);
    assert.deepEqual(revision.edits, broken.edits);
    assert.equal(revision.reason, "edit validation");
    assert.match(revision.feedback, /broken link.*Missing uploads/i);
    assert.doesNotMatch(JSON.stringify(retry.messages.filter(message => message.role === "system")), /Missing uploads/);
    assert.ok(getCurrentTools(retry.messages).some(tool => tool.name === "memory_search"));
    assert.match(revision.next, /self-check/);
});

test("looking up existing coverage does not load or send source records", async () => {
    const f = await fixture([candidates, fetchPage, {edits: []}]);
    const {write} = await f.extract();
    assert.deepEqual(await write(snapshot, [], () => assert.fail("no sources needed for a lookup")), []);
    const result = f.requests[2].messages.at(-1);
    assert.ok(result?.role === "toolResult" && !result.isError);
    assert.deepEqual(JSON.parse(contentText(result.content)), {
        pages: [{title: page.title, content: page.content}], missing: [],
    });
});

function nearlyFull(wiki: Snapshot): Snapshot {
    const reserved = wikiCapacity(wiki).characters.used + 1;
    const filler = Array.from({length: 200}, (_, i) => {
        const title = "Spare " + i;
        const size = 2500 - title.length - (i ? 0 : reserved);
        return {...page, title, id: String(i), content: wiki.landing.padEnd(size, ".")};
    });
    return {...wiki, pages: [...wiki.pages, ...filler]};
}

test("wiki overflow, broken links and renewed overflow retain earlier checks and fresh projections", async () => {
    const original = {...page, title: "A", content: "Keep retries. Wait for uploads."};
    const landing = "[[A]]";
    const draft = (content: string) => ({edits: [{...put, original: "A", title: "A🌕", content}]});
    const cut = (content: string) => ({edits: [{...put, original: "A", title: "A", content}]});
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: ["A"]}}, draft(original.content),
        cut("Queue [[Missing]]."), draft("Queue uploads. Keep retries."), cut("Queue uploads. Keep retries.")]);
    const {write} = await f.extract();
    assert.equal((await write(nearlyFull({revision: 1, landing, pages: [original]}))).length, 1);
    const drafts = f.requests.map(prompt).filter(input => input.observations && input.revision);
    assert.equal(drafts.length, 3);
    const [first, second, third] = drafts.map(d => d.revision);
    assert.equal(drafts[0].capacity.characters.remaining, 1);
    // One extra code point in the title, landing and 200 rewritten incoming links.
    assert.deepEqual(first.projected.characters, {used: 500201, limit: 500000, remaining: 0, overBy: 201});
    assert.deepEqual(first.characterDelta, {byEdit: [1], linkRewrites: 201});
    assert.match(first.feedback, /at least 201 characters/);
    assert.equal(first.rule, "wiki length");
    assert.equal(second.rule, "broken link");
    assert.equal(second.projected, undefined);
    assert.deepEqual(third.earlierChecks, [first, second].map(({reason, rule, feedback}) => ({reason, rule, feedback})));
    assert.equal(third.rule, "wiki length");
    assert.equal(third.projected.characters.overBy, 201 + "Queue uploads. Keep retries.".length - original.content.length);
    assert.deepEqual(third.pages, [{title: "A", content: original.content}]);
    assert.doesNotMatch(JSON.stringify(f.events), /Missing|A🌕|Keep retries/);
});

test("a capacity rejection reports distinct landing and merge budgets", async () => {
    const other = {...page, id: "1:2", title: "Uploads", content: "Keep retries."};
    const landing = {kind: "landing", content: "🌕"};
    const merged = {...put, merge: [other.title], content: put.content + " Keep retries when queued uploads fail to reach the server."};
    const f = await fixture([candidates, {...fetchPage, arguments: {titles: [page.title, other.title]}},
        {edits: [landing, merged]}, {edits: []}]);
    const {write} = await f.extract();
    await assert.rejects(write(nearlyFull({...snapshot, pages: [page, other]})), {reason: "edit validation", rule: "wiki length"});
    const {revision} = prompt(f.requests.at(-1)!);
    assert.deepEqual(revision.characterDelta, {
        byEdit: [1 - snapshot.landing.length, merged.content.length - page.content.length - other.title.length - other.content.length],
        linkRewrites: 0,
    });
});

test("an unread page must be fetched on revision before the editor can resubmit it", async () => {
    const f = await fixture([candidates, edit, fetchPage, edit]);
    assert.deepEqual(await f.propose(), [
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [prior, entries[3].source]},
    ]);
    const retry = f.requests[2];
    assert.equal(prompt(retry).revision.reason, "edit unread page");
    assert.deepEqual(prompt(retry).revision.pages, []);
    assert.ok(getCurrentTools(retry.messages).some(tool => tool.name === "memory_fetch"));
    assert.doesNotMatch(JSON.stringify(f.requests[3].messages), /private-past-session|sourceSessions|sourceSessionCount/);
    assert.equal(f.requests.length, 4);
});

test("each newly fetched page advances validation of the same merge", async () => {
    const other = {...page, id: "1:2", title: "Project / Uploads"};
    const merge = {edits: [{...put, merge: [other.title]}]};
    const fetchOther = {...fetchPage, arguments: {titles: [other.title]}};
    const f = await fixture([candidates, merge, fetchPage, merge, fetchOther, merge]);
    const {write} = await f.extract();
    const changes = await write({...snapshot, pages: [page, other]});
    assert.deepEqual(changes.map(change => change.kind), ["delete", "put"]);
    assert.equal(prompt(f.requests.at(-1)!).draftRound, 3);
});

test("lookups do not advance draft rounds and each replacement receives fresh validation", async () => {
    const searches = Array.from({length: 9}, (_, i) => ({
        type: "toolCall", id: `search-${i}`, name: "memory_search", arguments: {query: `topic ${i}`},
    }));
    const unselected = {edits: [{...put, evidence: [2]}]};
    const broken = {edits: [{...put, content: "Queue [[Missing]]."}]};
    const f = await fixture([candidates, ...searches, fetchPage, unselected, broken, edit]);
    assert.equal((await f.propose()).length, 1);
    assert.equal(f.usage.length, 14);
    const drafts = f.requests.filter(request => prompt(request).observations);
    assert.deepEqual(drafts.map(request => prompt(request).draftRound), [...Array(11).fill(1), 2, 3]);
    for (const request of drafts) {
        const system = getCurrentSystemPrompt(request.messages);
        assert.match(system, /few draft rounds/);
        assert.doesNotMatch(system, /at most \d+ model responses|final JSON now/);
    }
    assert.deepEqual(drafts.slice(-2).map(request => prompt(request).revision.edits), [unselected.edits, broken.edits]);
});

test("the draft round is guidance even beyond the former maximum", async () => {
    const rejected = Array.from({length: 33}, (_, n) => ({edits: [{...put, content: `Queue [[Missing ${n}]].`}]}));
    const f = await fixture([candidates, fetchPage, ...rejected, edit]);
    assert.equal((await f.propose()).length, 1);
    assert.equal(prompt(f.requests.at(-1)!).draftRound, 34);
    assert.equal(f.usage.length, 36);
});

test("empty edits after a rejection cannot turn it into a successful no-change checkpoint", async () => {
    const f = await fixture([candidates, fetchPage, {edits: [{...put, evidence: [0]}]}, {edits: []}]);
    await assert.rejects(f.propose(), DreamRejected);
    assert.equal(f.requests.length, 4);
    assert.equal(prompt(f.requests[3]).revision.reason, "edit evidence");
    assert.deepEqual(f.events.at(-1), {event: "rejected", reason: "edit evidence", rule: undefined, decision: "empty revision"});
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
