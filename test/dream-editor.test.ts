import assert from "node:assert/strict";
import test from "node:test";
import {
    createAssistantMessageEventStream, getCurrentTools, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, type ExtensionContext, type UsageRecord} from "@earendil-works/pi-coding-agent";
import {DreamEditor, DreamRejected, DreamSubmissionFailure} from "../src/memory/DreamEditor.js";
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

test("corrects a fetched page with fresh evidence and independently reviews even dialogue omitted by extraction", async () => {
    const f = await fixture([candidates, fetchPage, edit, {accept: true}]);
    const {reading, write} = await f.extract(8);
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
    assert.deepEqual(prompt(editor), {...candidates, landing: snapshot.landing, lookupHints: [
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
    const {write} = await f.extract(8);
    const changes = await write({...snapshot, pages: [page, other]}, [],
        id => id === page.id ? old : [old[0], prior]);
    assert.deepEqual(changes, [
        {kind: "delete", id: other.id},
        {kind: "put", id: page.id, title: page.title, content: put.content, sources: [...old, prior, entries[3].source]},
    ]);
});

test("no pending evidence costs nothing, no observations stop after one response and no edits skip review", async () => {
    const f = await fixture([{observations: []}, candidates, {edits: []}]);
    assert.deepEqual(await f.propose(8, [entries[0]]), []);
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await f.propose(8), []);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await f.propose(8), []);
    assert.equal(f.requests.length, 3);
});

test("empty wikis offer no navigation; safe reason codes distinguish phases and review decisions", async () => {
    const f = await fixture([
        {observations: [{note: "bad", evidence: [0]}]},
        {observations: false},
        candidates, {edits: [{kind: "put", title: "A", content: "Fact", evidence: [3]}]}, {accept: false, reason: "stale"},
        candidates, fetchPage, {edits: [{...put, evidence: [2]}]},
        candidates, fetchPage, {edits: [{...put, content: "See [[Not found]]"}]},
    ]);
    await assert.rejects(f.extract(8), {reason: "read evidence"});
    await assert.rejects(f.extract(8), {reason: "read schema"});
    const {write} = await f.extract(8);
    await assert.rejects(write({revision: 0, landing: "", pages: []}), {reason: "review stale"});
    assert.deepEqual(getCurrentTools(f.requests[3].messages), []);
    await assert.rejects(f.propose(8), {reason: "edit evidence"});
    await assert.rejects(f.propose(8), {reason: "edit validation"});
});

test("unread, ungrounded, stale, unrelated, broken and review-rejected proposals cannot publish", async () => {
    const f = await fixture([
        {observations: [{note: "already processed", evidence: [0]}]},
        {observations: [{note: "missing", evidence: [99]}]},
        candidates, edit,
        candidates, fetchPage, {edits: [{...put, evidence: []}]},
        candidates, fetchPage, {edits: [{...put, evidence: [1]}]},
        candidates, fetchPage, {edits: [{...put, evidence: [2]}]},
        candidates, fetchPage, {edits: [{...put, content: "See [[Missing]]"}]},
        candidates, fetchPage, edit, {accept: false},
        fetchPage, {edits: [{...put, evidence: [0]}]},
    ]);
    for (let i = 0; i < 2; i++) await assert.rejects(f.extract(8), DreamRejected);
    await assert.rejects(f.propose(8), DreamRejected);
    await assert.rejects(f.propose(8), DreamSubmissionFailure); // Empty evidence violates the response schema.
    for (let i = 0; i < 4; i++) await assert.rejects(f.propose(8), DreamRejected);
    await assert.rejects(f.propose(2), DreamRejected);
    assert.equal(f.requests.length, 22);
});

test("small budgets defer all model work to the writer, which respects cancellation after reading", async () => {
    const f = await fixture([candidates]);
    for (const budget of [2, 3]) {
        assert.deepEqual((await f.extract(budget)).reading, {entries});
    }
    assert.equal(f.requests.length, 0);
    const controller = new AbortController();
    const {write} = await f.extract(8, entries, controller.signal);
    controller.abort();
    await assert.rejects(write(), {name: "AbortError"});
    assert.equal(f.requests.length, 1);
});

test("turn budgets include navigation, extraction and review and reset for every session", async () => {
    const f = await fixture([fetchPage, fetchPage, fetchPage, edit, fetchPage, edit, {accept: true}, candidates, fetchPage, edit, {accept: true}]);
    await assert.rejects(f.propose(2), /turn limit/);
    assert.equal(f.requests.length, 2);
    for (const budget of [2, 3, 4]) {
        const start: number = f.requests.length;
        assert.equal((await f.propose(budget)).length, 1);
        assert.equal(f.requests.length - start, budget);
        assert.equal(prompt(f.requests[start]).evidence.length, entries.length);
    }
});

test("a complete oversized dialogue is deferred before dispatch, and navigation can also exhaust the window", async () => {
    const pages = Array.from({length: 8}, (_, index) => ({...page, title: `Topic ${index}`, id: `${index}`, content: "x".repeat(2000)}));
    const f = await fixture([{...fetchPage, arguments: {titles: pages.map(item => item.title)}}], 4096);
    await assert.rejects(f.extract(8, [{...entries[0], text: "old ".repeat(9000)}, ...entries.slice(1)]), SessionTooLarge);
    assert.equal(f.requests.length, 0);
    const {write} = await f.extract(2);
    await assert.rejects(write({...snapshot, landing: "", pages}), SessionTooLarge);
    assert.equal(f.requests.length, 1);
    assert.equal(f.usage.length, 1);
});

test("provider overflow defers the session but other provider errors remain fatal", async () => {
    const f = await fixture([new Error("prompt is too long"), {truncated: true}, new Error("provider offline")]);
    await assert.rejects(f.propose(8), SessionTooLarge);
    await assert.rejects(f.propose(8), DreamSubmissionFailure);
    await assert.rejects(f.propose(8), /model request failed/);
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
    const extract = async (maxTurns: number, dialogue = entries, signal = new AbortController().signal) => {
        const settings = {model: "offline/dream", thinking: "medium", maxTurns, readers: 4} as const;
        const reading = await editor.extract(ctx, settings, dialogue, signal, onUsage);
        const write = (wiki: Snapshot = snapshot, hints: Lookup[] = [], sourcesFor: (id: string) => Source[] = () => [prior]) =>
            editor.propose(ctx, settings, wiki, reading, hints, signal, onUsage, phase => progress.push(phase), sourcesFor);
        return {reading, write};
    };
    const propose = async (maxTurns: number, dialogue = entries) => (await extract(maxTurns, dialogue)).write();
    return {extract, propose, requests, usage, progress};
}
