import assert from "node:assert/strict";
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {
    contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, SessionManager, type ExtensionToolContext} from "@earendil-works/pi-coding-agent";
import {memoryTool} from "../src/memory/Librarian.js";
import {MemoryRuntime} from "../src/memory/MemoryRuntime.js";
import {wikiCapacity, type Change} from "../src/memory/MemoryStore.js";
import {recordChildSessionIdentity} from "../src/sessions/SessionIdentity.js";

function fixture(t: TestContext) {
    const root = mkdtempSync(path.join(tmpdir(), "pilot-memory-journey-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
    t.after(() => {
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(root, {recursive: true, force: true});
    });
    const main = SessionManager.create(root, undefined, {id: "private-main-session"});
    return {root, main};
}

function veto(reason: string, fix: string) {
    return final({accept: false, issues: [{edit: 0, reason, problem: "Incorrect Kestrel detail", basis: "Entry 0 specifies mica.", fix}]});
}

function rejectionLog(root: string) {
    const file = path.join(root, "logs", "dream-rejections.log");
    const text = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(text, /private-main-session|private critique|Kestrel|mica|cost estimate|Silver|missing title/i);
    assert.doesNotMatch(text, /remainingTurns|insufficient budget/);
    return text.trim().split("\n").map(line => JSON.parse(line));
}

test("a resumed session's correction reaches a cited answer without exposing its private sources", async t => {
    const {root, main} = fixture(t);
    const child = SessionManager.create(root, main.getSessionDir());
    recordChildSessionIdentity(child, {parentAgentIdentifier: main.getSessionId()});
    child.appendMessage({role: "user", timestamp: 1, content: "child-canary: use a brass gate"});
    main.appendMessage({role: "user", timestamp: 2, content: "For Kestrel's tide clock, try a silver gate."});

    const title = "Kestrel / Tide clock";
    const landing = `Timing hardware: [[${title}]]`;
    const fact = "Kestrel uses a mica gate to suppress the 17th harmonic.";
    const observations = [{note: fact, evidence: [1], context: [0]}];
    const edits = [{kind: "put", title, content: fact, evidence: [1]}, {kind: "landing", content: landing}];
    const purpose = "Why was Kestrel's gate chosen?";
    const answer = {outcome: "answered", answer: fact, citations: [title]};
    const unknown = {outcome: "unanswered", answer: "No record of the supplier.", citations: []};
    const {registry, model, requests} = await scriptedRegistry([
        final({observations: []}),
        final({observations}), final({edits}), final({accept: true}),
        {type: "toolCall", id: "fetch", name: "memory_fetch", arguments: {titles: [title]}}, final(answer),
        {type: "toolCall", id: "search", name: "memory_search", arguments: {query: "supplier"}}, final(unknown),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "wiki"));
    const run = {settings: memory.settings(), model: `${model.provider}/${model.id}`};
    assert.doesNotMatch(await memory.dream(ctx, run), /excluded|child-canary/);
    assert.equal(requests.length, 1);
    const entryId = main.appendMessage({role: "user", timestamp: 3, content: `Correction: ${fact}`});
    await memory.dream(ctx, run);
    assert.equal(requests.length, 4);
    const {evidence} = prompt(requests[1]);
    assert.equal(evidence.length, 2);
    assert.equal(evidence[0].processed, true);
    assert.match(evidence[0].text, /silver gate/);
    assert.equal(evidence[1].processed, false);
    assert.ok(evidence[1].text.includes(`Correction: ${fact}`));
    assert.deepEqual(prompt(requests[2]).observations, observations);
    const review = prompt(requests[3]);
    assert.deepEqual(review.evidence, evidence);
    assert.deepEqual(review.edits, edits);

    const {wiki, source} = published(memory);
    assert.equal(wiki.landing, landing);
    assert.equal(source.sessionId, main.getSessionId());
    assert.equal(source.entryId, entryId);

    const tool = memoryTool(() => memory.open(), () => {});
    const result = await tool.execute("gate", {purpose}, undefined, undefined, ctx);
    assert.deepEqual(prompt(requests[4]), {purpose, landing});
    assert.deepEqual(toolOutput(requests[5]), {pages: [{title, content: fact}], missing: []});
    assert.deepEqual(JSON.parse(contentText(result.content)), answer);
    const missing = await tool.execute("vendor", {purpose: "Who was Kestrel's supplier?"}, undefined, undefined, ctx);
    assert.deepEqual(prompt(requests[6]), {purpose: "Who was Kestrel's supplier?", landing});
    assert.deepEqual(toolOutput(requests[7]), []);
    assert.deepEqual(JSON.parse(contentText(missing.content)), unknown);

    assert.doesNotMatch(JSON.stringify(requests), /child-canary/);
    for (const {messages} of requests) assert.doesNotMatch(getCurrentSystemPrompt(messages), /Kestrel|Timing hardware|silver gate/);
    const exposed = JSON.stringify([wiki, requests.slice(4), result, missing]);
    assert.doesNotMatch(exposed, /silver gate|child-canary|Correction:/);
    for (const value of Object.values(source)) assert.ok(!exposed.includes(value));
});

test("private-source and review feedback stay local; only the corrected draft is committed", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Kestrel uses mica."});
    const put = {kind: "put", title: "Kestrel", content: "Kestrel uses mica.", evidence: [0]};
    const landing = {kind: "landing", content: "[[Kestrel]]"};
    const feedback = "Remove the unsupported cost estimate.";
    const {registry, model, requests} = await scriptedRegistry([
        final({observations: [{note: put.content, evidence: [0]}]}),
        final({edits: [{...put, content: main.getSessionId()}, landing]}),
        final({edits: [{...put, content: "Kestrel uses mica costing $99."}, landing]}),
        veto("unsupported", feedback),
        final({edits: [put, landing]}), final({accept: true}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const run = {settings: memory.settings(), model: "offline/fixture"};
    const result = await memory.dream(ctx, run);
    assert.match(result, /1 session processed.*2 memory changes.*12 tokens/);
    assert.equal(prompt(requests[2]).revision.reason, "private source");
    assert.match(prompt(requests[2]).revision.feedback, /edits\[0\]\.content/);
    assert.doesNotMatch(prompt(requests[2]).revision.feedback, /private-main-session/);
    assert.equal(prompt(requests[4]).revision.feedback[0].fix, feedback);
    assert.doesNotMatch(JSON.stringify([requests[3], requests[5], result, memory.history()]), /private-main-session|cost estimate/);
    assert.doesNotMatch(result, /rejected|failed/);
    const records = rejectionLog(root);
    assert.deepEqual(records.map(r => [r.event, r.reason, r.revisions, r.responses]), [
        ["rejected", "private source", 0, 2], ["revision", undefined, 1, 2],
        ["rejected", "review unsupported", 1, 4], ["revision", undefined, 2, 4],
        ["committed", undefined, 2, 6],
    ]);
    assert.ok(records.every(r => r.position === 1 && r.runStarted === records[0].runStarted && r.model === run.model));
    assert.equal(existsSync(path.join(root, "logs", "dream-errors.log")), false);
    const {wiki} = published(memory);
    assert.equal(wiki.revision, 1);
    assert.equal(wiki.landing, landing.content);
    assert.equal(wiki.pages[0].content, put.content);
    assert.match(await memory.dream(ctx, run), /1 unchanged/);
    assert.equal(requests.length, 6);
});

for (const outcome of ["repeated veto", "empty revision", "cancellation"]) {
    test(outcome + " during revision leaves the session pending for the next manual dream", async t => {
        const {root, main} = fixture(t);
        main.appendMessage({role: "user", timestamp: 1, content: "Kestrel uses mica."});
        const reading = final({observations: [{note: "Mica", evidence: [0]}]});
        const draft = final({edits: [{kind: "put", title: "Kestrel", content: "Silver", evidence: [0]}]});
        const {registry, model, requests} = await scriptedRegistry([
            reading, draft, veto("correction", "private critique"),
            ...(outcome === "cancellation" ? [] : [outcome === "empty revision" ? final({edits: []}) : draft]),
            reading, final({edits: [{kind: "put", title: "Kestrel", content: "Mica", evidence: [0]}]}), final({accept: true}),
        ]);
        const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
        const memory = new MemoryRuntime(path.join(root, "memory"));
        const run = {settings: memory.settings(), model: "offline/fixture"};
        const controller = new AbortController();
        const result = await memory.dream(ctx, {...run, signal: controller.signal, report: ({phase}) => {
            if (outcome === "cancellation" && phase === "Revising edits") {
                assert.equal(rejectionLog(root)[0].decision, "revise");
                controller.abort();
            }
        }});
        assert.match(result, outcome === "cancellation" ? /Cancelled.*1 unfinished/ : /1 rejected \(1 review correction\)/);
        assert.doesNotMatch(JSON.stringify([result, memory.history()]), /private critique/);
        assert.equal(requests.length, outcome === "cancellation" ? 3 : 4);
        const log = rejectionLog(root);
        assert.equal(log.at(-1).event, "pending");
        if (outcome === "cancellation") {
            assert.equal(log.at(-1).status, "cancelled");
            assert.equal(log.at(-1).revisions, 0);
        } else {
            assert.equal(log.at(-2).decision, outcome);
            assert.equal(log.at(-1).status, "rejected");
            assert.equal(log.at(-1).revisions, 1);
        }
        assert.match(await memory.dream(ctx, run), /1 session processed/);
        assert.equal(published(memory).wiki.pages[0].content, "Mica");
    });
}

test("a seventh-response veto still gets a revised draft and independent review before publication", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Kestrel uses mica."});
    const put = {kind: "put", title: "Kestrel", content: "Kestrel uses mica.", evidence: [0]};
    const draft = (content: string) => final({edits: [{...put, content}]});
    const feedback = "Remove the unsupported cost estimate.";
    const {registry, model, requests} = await scriptedRegistry([
        final({observations: [{note: put.content, evidence: [0]}]}),
        draft("Kestrel uses [[missing title]]."), draft("Kestrel uses [[missing title 2]]."),
        draft("Kestrel uses silver."), veto("correction", "private critique"),
        draft("Kestrel uses mica costing $99."), veto("unsupported", feedback),
        draft(put.content), final({accept: true}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const result = await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});
    assert.match(result, /1 session processed.*1 memory change.*18 tokens/);
    assert.doesNotMatch(result, /rejected|failed/);
    assert.equal(requests.length, 9);
    assert.equal(prompt(requests[7]).revision.feedback[0].fix, feedback);
    assert.deepEqual(prompt(requests[8]).evidence, prompt(requests[0]).evidence);
    assert.deepEqual(prompt(requests[8]).edits, [put]);
    assert.doesNotMatch(JSON.stringify(requests[8]), /cost estimate|\$99|missing title|silver/i);
    const {wiki} = published(memory);
    assert.equal(wiki.revision, 1);
    assert.equal(wiki.pages[0].content, put.content);
    const log = rejectionLog(root);
    assert.deepEqual(log.map(r => [r.event, r.decision, r.rule, r.responses]), [
        ["rejected", "revise", "broken link", 2], ["revision", undefined, undefined, 2],
        ["rejected", "revise", "broken link", 3], ["revision", undefined, undefined, 3],
        ["rejected", "revise", undefined, 5], ["revision", undefined, undefined, 5],
        ["rejected", "revise", undefined, 7], ["revision", undefined, undefined, 7],
        ["committed", undefined, undefined, 9],
    ]);
    assert.equal(log.at(-3).reason, "review unsupported");
    assert.equal(log.at(-1).revisions, 4);
});

test("reader rejections and a failed revision have distinct pending outcomes", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Kestrel uses mica."});
    const {registry, model} = await scriptedRegistry([
        final({observations: [{note: "Mica", evidence: [99]}]}),
        final({observations: [{note: "Mica", evidence: [0]}]}),
        final({edits: [{kind: "put", title: "Kestrel", content: "Silver", evidence: [0]}]}),
        veto("correction", "private critique"),
        final({edits: false}), final({edits: false}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const run = {settings: memory.settings(), model: "offline/fixture"};
    assert.match(await memory.dream(ctx, run), /1 rejected/);
    assert.match(await memory.dream(ctx, run), /1 failed/);
    const pending = rejectionLog(root).filter(r => r.event === "pending");
    assert.deepEqual(pending.map(r => [r.status, r.reason, r.revisions, r.responses]), [
        ["rejected", "read evidence", 0, 1], ["failed", "edit schema", 1, 5],
    ]);
    const failure = JSON.parse(readFileSync(path.join(root, "logs", "dream-errors.log"), "utf8"));
    assert.equal(failure.reason, "edit schema");
    assert.equal(failure.responses, 5);
    assert.ok(!("remainingTurns" in failure));
    assert.equal(failure.runStarted, pending[1].runStarted);
});

test("the editor sees lower limits while full-sized pages and landing text reach review and publication intact", async t => {
    const {root, main} = fixture(t);
    const content = "Kestrel uses a mica gate.".padEnd(2500, "x");
    main.appendMessage({role: "user", timestamp: 1, content});
    const landing = "[[Kestrel]]".padEnd(5000, "x");
    const edits = [{kind: "put", title: "Kestrel", content, evidence: [0]}, {kind: "landing", content: landing}];
    const {registry, model, requests} = await scriptedRegistry([
        final({observations: [{note: "Kestrel uses a mica gate.", evidence: [0]}]}),
        final({edits}), final({accept: true}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});

    const system = getCurrentSystemPrompt(requests[1].messages);
    assert.match(system, /\b2000\b/);
    assert.match(system, /\b4000\b/);
    assert.doesNotMatch(system, /\b(2500|5000)\b/);
    assert.deepEqual(prompt(requests[2]).edits, edits);
    const {wiki} = published(memory);
    assert.equal(wiki.pages[0].content, content);
    assert.equal(wiki.landing, landing);
});

test("a failed edit logs the violated constraint, not the dialogue, generated content or private source", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "private dialogue"});
    const {registry, model} = await scriptedRegistry([
        final({observations: [{note: "private note", evidence: [0]}]}),
        final({edits: [
            {kind: "put", title: "private title", content: "private".padEnd(2501, "x"), evidence: [0]},
            {kind: "landing", content: "private".padEnd(5001, "x")},
        ]}),
        noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const run = {settings: memory.settings(), model: "offline/fixture"};
    assert.match(await memory.dream(ctx, run), /1 failed \(1 edit schema\)/);
    assert.equal(existsSync(path.join(root, "logs", "dream-rejections.log")), false);
    const file = path.join(root, "logs", "dream-errors.log");
    const line = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(line, /private/);
    const record = JSON.parse(line);
    assert.equal(record.reason, "edit schema");
    assert.equal(record.position, 1);
    assert.equal(record.model, run.model);
    assert.deepEqual(record.issues, [
        "/edits/0/content maxLength 2500 (got 2501)",
        "/edits/1/content maxLength 5000 (got 5001)",
    ]);
});

const observation = final({observations: [{note: "Pending evidence", evidence: [0]}]});
const accepted = final({accept: true});
const noEdits = final({edits: []});
const topic = (index: number) => "Topic " + String(index).padStart(3, "0");
const fetchTopics = (...indices: number[]) => ({type: "toolCall" as const, id: "fetch-" + indices.join("-"),
    name: "memory_fetch", arguments: {titles: indices.map(topic)}});
const compact = (content: string, merge: number[] = [], survivor = 0) =>
    final({edits: [{title: topic(survivor), content, merge: merge.map(topic)}]});
const oldSource = (index: number) => ({sessionId: "private-old-" + index, entryId: "old", fingerprint: String(index)});

function seed(memory: MemoryRuntime, count: number, size: number, extra = 0) {
    const landing = "[[Topic 001]]";
    const pages = Array.from({length: count}, (_, i): Change => {
        const title = topic(i);
        const text = "Fact " + i + "." + (i === count - 1 ? landing : "");
        const content = text.padEnd(size - title.length + (i ? 0 : extra - landing.length), " ");
        return {kind: "put", title, content, sources: [oldSource(i)]};
    });
    const store = memory.open();
    try { return store.publish(0, [...pages, {kind: "landing", content: landing}]); } finally { store.close(); }
}

test("exactly 80% permits a session; the next writer compresses below both marks before editing", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence one"});
    const other = SessionManager.create(root, main.getSessionDir(), {id: "second-main"});
    other.appendMessage({role: "user", timestamp: 2, content: "Pending evidence two"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    memory.save({...memory.settings(), readers: 1});
    const before = seed(memory, 400, 1000);
    assert.equal(wikiCapacity(before).characters.used, 400000);
    const add = (title: string) => final({edits: [{kind: "put", title, content: "Pending evidence", evidence: [0]}]});
    const {registry, model, requests} = await scriptedRegistry([
        observation, add("Z first"), accepted, observation,
        {type: "toolCall", id: "list", name: "memory_overview", arguments: {}},
        fetchTopics(0, 1, 200), compact("Fact 0. Fact 1.", [1]), accepted,
        {type: "toolCall", id: "search", name: "memory_search", arguments: {query: "Fact 389."}},
        fetchTopics(8, 389), compact("Fact 8. Fact 389.", [389], 8), accepted,
        add("Z second"), accepted,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const result = await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});
    assert.match(result, /2 sessions processed.*1 compression.*28 tokens$/m);
    assert.equal(requests.length, 14);
    assert.equal(prompt(requests[1]).capacity.pages.used, 400);
    assert.deepEqual(prompt(requests[4]).reductionsNeeded, {pages: 2, characters: 24});
    assert.equal(toolOutput(requests[5]).length, 401);
    assert.deepEqual(prompt(requests[7]).priorPages.map((p: {title: string}) => p.title), [topic(0), topic(1)]);
    assert.deepEqual(prompt(requests[8]).reductionsNeeded, {pages: 1, characters: 0});
    assert.equal(prompt(requests[8]).savedSoFar.pages, 1);
    assert.equal(prompt(requests[8]).landing, "[[Topic 000]]");
    assert.deepEqual(toolOutput(requests[9]), [topic(389)]);
    for (const request of requests.slice(4, 12)) {
        const tools = getCurrentTools(request.messages).map(tool => tool.name);
        assert.deepEqual(tools, prompt(request).priorPages ? [] : ["memory_overview", "memory_search", "memory_fetch"]);
        assert.doesNotMatch(JSON.stringify(request.messages), /private-old|private-main|Pending evidence two|sourceSessions/);
    }
    const editor = prompt(requests[12]);
    assert.equal(editor.capacity.pages.used, 399);
    assert.ok(editor.capacity.characters.used < 400000);
    assert.equal(editor.landing, "[[Topic 000]]");
    const store = memory.open();
    try {
        const wiki = store.snapshot();
        assert.equal(wiki.revision, 4); // seed, first session, one compression, second session
        assert.equal(wiki.pages.length, 400);
        assert.deepEqual(store.sources(before.pages[0].id), [oldSource(0), oldSource(1)]);
        assert.deepEqual(store.sources(before.pages[8].id), [oldSource(8), oldSource(389)]);
        assert.deepEqual(store.sources(before.pages[399].id), [oldSource(399)]);
        assert.match(wiki.pages.find(p => p.title === "Topic 399")!.content, /\[\[Topic 000\]\]/);
        assert.ok(!wiki.pages.some(p => p.title === "Topic 001" || p.title === "Topic 389"));
    } finally { store.close(); }
});

test("compression can merge more than eight distant pages without changing unrelated content", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const merge = [1, 25, 50, 75, 100, 125, 150, 175, 399];
    const selected = [0, ...merge];
    const content = selected.map(index => "Fact " + index + ".").join(" ");
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(...selected), compact(content, merge), accepted, noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});
    assert.equal(prompt(requests[3]).priorPages.length, selected.length);
    const store = memory.open();
    try {
        const wiki = store.snapshot();
        assert.equal(wiki.pages.length, 401 - merge.length);
        assert.deepEqual(store.sources(before.pages[0].id), selected.map(oldSource));
        assert.deepEqual(wiki.pages.find(p => p.title === topic(87)), before.pages[87]);
    } finally { store.close(); }
});

test("character-only pressure: review loss is corrected and exactly 400000 characters is not a stopping point", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 200, 2000, 2);
    const issue = {edit: 0, reason: "loss", problem: "Fact lost", basis: "Topic 000", fix: "Restore Fact 0."};
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0), compact("Gone"), final({accept: false, issues: [issue]}),
        compact(before.pages[0].content.slice(0, -2)), accepted, fetchTopics(8), compact("Fact 8.", [], 8), accepted, noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});
    assert.deepEqual(prompt(requests[1]).reductionsNeeded, {characters: 3, pages: 0});
    assert.deepEqual(prompt(requests[4]).revision.feedback, [issue]);
    assert.doesNotMatch(JSON.stringify(requests[5]), /Fact lost|Gone/);
    assert.equal(prompt(requests[6]).capacity.characters.used, 400000);
    assert.ok(prompt(requests[9]).capacity.characters.used < 400000);
    const store = memory.open();
    try {
        assert.equal(store.snapshot().pages.length, 200);
        assert.deepEqual(store.sources(before.pages[0].id), [oldSource(0)]);
    } finally { store.close(); }
});

test("compression retains field errors, reviewer objections and exact net costs across repairs", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const issue = {edit: 0, reason: "loss", problem: "Missing fact", basis: "Topic 002", fix: "Restore Fact 2."};
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0, 1), final({edits: [{title: topic(0), content: "Invalid title", merge: [88]}]}),
        compact("Fact 0. Fact 1.", [1, 2]), fetchTopics(2), compact("Fact 0. Fact 1.", [1, 2]),
        final({accept: false, issues: [issue]}), compact("Fact 0."), compact("Still no merge."),
        fetchTopics(1, 2), compact("Fact 0. Fact 1. Fact 2.", [1, 2]), accepted, noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});
    const repair = prompt(requests[3]).submissionRepair;
    assert.match(repair.issues.join(" "), /merge\/0.*string/);
    assert.match(prompt(requests[4]).revision.feedback, /Fetch.*Topic 002/);
    const reviewRetry = prompt(requests[7]).revision;
    assert.deepEqual(reviewRetry.feedback, [issue]);
    assert.equal(reviewRetry.saved.pages, 2);
    assert.equal(reviewRetry.characterDelta.linkRewrites, 0);
    assert.deepEqual(reviewRetry.reductionsIfApproved, {pages: 0, characters: 0});
    const retry = prompt(requests[8]);
    assert.equal(retry.revision.saved.characters, before.pages[0].content.length - "Fact 0.".length);
    assert.match(retry.revision.feedback.fix, /merge at least two/);
    assert.equal(retry.revision.earlierFindings[0].fix, issue.fix);
    assert.equal(retry.reductionsNeeded.pages, 2);
    assert.equal(prompt(requests[9]).draftRound, 5);
    assert.doesNotMatch(JSON.stringify(requests[11]), /Restore Fact 2|Invalid title|earlierFindings|submissionRepair/);
});

test("page-only pressure: cancelling after a partial reduction leaves the wiki and session untouched", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0, 1), compact("Fact 0. Fact 1.", [1]), accepted,
        observation, fetchTopics(0, 1, 2), compact("Fact 0. Fact 1. Fact 2.", [1, 2]), accepted, noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const run = {settings: memory.settings(), model: "offline/fixture"};
    const controller = new AbortController();
    const result = await memory.dream(ctx, {...run, signal: controller.signal, report: ({phase}) => {
        if (phase === "Compressing memory · 1 page to free") controller.abort();
    }});
    assert.match(result, /Cancelled.*1 unfinished/);
    const store = memory.open();
    try { assert.deepEqual(store.snapshot(), before); } finally { store.close(); }
    assert.match(await memory.dream(ctx, run), /1 session processed.*1 compression/);
    assert.equal(prompt(requests[8]).capacity.pages.used, 399);
});

test("a subsequent proposal inherits prior merges and commits independently of a rejected session", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0, 1), compact("Fact 0. Fact 1.", [1]), accepted,
        fetchTopics(0, 1, 2), compact("Fact 0. Fact 1. Fact 2.", [2]), accepted,
        final({edits: [{kind: "put", title: "Unsupported", content: "Unrelated", evidence: [0]}]}),
        veto("unsupported", "Omit this claim."), noEdits,
        observation, noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const run = {settings: memory.settings(), model: "offline/fixture"};
    const summary = await memory.dream(ctx, run);
    assert.match(summary, /0 sessions processed.*1 compression.*1 rejected.*8 on uncommitted sessions/);
    assert.equal(toolOutput(requests[5]).pages[0].content, "Fact 0. Fact 1.");
    assert.deepEqual(toolOutput(requests[5]).missing, [topic(1)]);
    assert.equal(prompt(requests[5]).savedSoFar.pages, 1);
    const store = memory.open();
    try {
        assert.equal(store.snapshot().revision, 2);
        assert.equal(store.snapshot().pages.length, 399);
        assert.deepEqual(store.sources(before.pages[0].id), [oldSource(0), oldSource(1), oldSource(2)]);
    } finally { store.close(); }
    assert.match(await memory.dream(ctx, run), /1 session processed/);
    assert.equal(prompt(requests.at(-1)!).capacity.pages.used, 399);
});

test("compression cannot publish invalid merges or private references, and a model failure aborts before session edits", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0), compact("Bad", [0]), fetchTopics(1), compact("private-main-session", [1]),
        fetchTopics(16, 17, 18), compact("Fact 16. Fact 17. Fact 18.", [17, 18], 16), final({accept: false}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await assert.rejects(memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"}), /compression failed.*pending.*\n.*compression review schema/);
    assert.match(prompt(requests[3]).revision.feedback, /only once/);
    assert.match(prompt(requests[5]).revision.feedback, /Remove source IDs/);
    const store = memory.open();
    try { assert.deepEqual(store.snapshot(), before); } finally { store.close(); }
    assert.doesNotMatch(readFileSync(path.join(root, "logs", "dream-errors.log"), "utf8"), /private-main-session|Topic|Fact 16/);
});

test("repeating a vetoed merge stops without publishing earlier partial savings", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const before = seed(memory, 401, 100);
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0, 1), compact("Fact 0. Fact 1.", [1]), accepted,
        fetchTopics(10, 300), compact("Fact 10.", [300], 10), veto("loss", "Restore Fact 300."),
        final({edits: [{merge: [topic(300)], content: "Fact 10.", title: topic(10)}]}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await assert.rejects(memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"}), /compression.*pending/);
    assert.equal(requests.length, 8);
    const store = memory.open();
    try { assert.deepEqual(store.snapshot(), before); } finally { store.close(); }
});

test("no safe compression stops before ingestion, without retrying for the backlog", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "Pending evidence"});
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const other = SessionManager.create(root, main.getSessionDir(), {id: "another-session"});
    other.appendMessage({role: "user", timestamp: 2, content: "Second pending session"});
    memory.save({...memory.settings(), readers: 1});
    const before = seed(memory, 401, 100);
    const {registry, model, requests} = await scriptedRegistry([
        observation, fetchTopics(0), compact("No merge"), noEdits,
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    await assert.rejects(memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"}), /compression.*pending/);
    assert.match(prompt(requests[3]).revision.feedback.fix, /Reduce/);
    assert.equal(requests.length, 4);
    const store = memory.open();
    try { assert.deepEqual(store.snapshot(), before); } finally { store.close(); }
    assert.doesNotMatch(JSON.stringify(memory.history()), /Topic|Fact 0|Pending evidence/);
});

function published(memory: MemoryRuntime) {
    const store = memory.open();
    try {
        const wiki = store.snapshot();
        assert.equal(wiki.pages.length, 1);
        const sources = store.sources(wiki.pages[0].id);
        assert.equal(sources.length, 1);
        assert.ok(store.processed(sources[0]));
        return {wiki, source: sources[0]};
    } finally { store.close(); }
}

function prompt(context: Context) {
    const user = context.messages.find(message => message.role === "user");
    assert.ok(user && typeof user.content === "string");
    return JSON.parse(user.content);
}

function toolOutput(context: Context) {
    const last = context.messages.at(-1);
    assert.ok(last?.role === "toolResult" && !last.isError);
    return JSON.parse(contentText(last.content));
}

function final(value: object) {
    return {type: "text" as const, text: JSON.stringify(value)};
}

async function scriptedRegistry(script: AssistantMessage["content"]) {
    const runtime = await ModelRuntime.create({modelsPath: null, refreshOnCreate: false, credentials: {
        async read() { return undefined; }, async list() { return []; },
        async modify() { throw new Error("No writes"); }, async delete() { throw new Error("No writes"); },
    }});
    const cost = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0};
    runtime.registerProvider("offline", {
        apiKey: "fixture", baseUrl: "https://offline.invalid", api: "openai-responses",
        models: [{id: "fixture", name: "Fixture", reasoning: true, input: ["text"], cost, contextWindow: 32768, maxTokens: 1024}],
    });
    const registry = new ModelRegistry(runtime);
    const model = registry.find("offline", "fixture")!;
    registry.getAvailable = () => [model];
    const requests: Context[] = [];
    registry.streamSimple = (_, context) => {
        const block = script[requests.length];
        assert.ok(block, "unexpected model request");
        requests.push(context);
        const stream = createAssistantMessageEventStream();
        const reason = block.type === "toolCall" ? "toolUse" : "stop";
        stream.push({type: "done", reason, message: {
            role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 0,
            content: [block], stopReason: reason, usage: {input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost},
        }});
        return stream;
    };
    return {registry, model, requests};
}
