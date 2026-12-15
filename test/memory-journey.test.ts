import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {
    contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, SessionManager, type ExtensionToolContext} from "@earendil-works/pi-coding-agent";
import {memoryTool} from "../src/memory/Librarian.js";
import {MemoryRuntime} from "../src/memory/MemoryRuntime.js";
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
    await memory.dream(ctx, run);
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

test("the editor advertises 2000 characters but a 2500-character page reaches review and publication intact", async t => {
    const {root, main} = fixture(t);
    const content = "Kestrel uses a mica gate.".padEnd(2500, "x");
    main.appendMessage({role: "user", timestamp: 1, content});
    const edits = [{kind: "put", title: "Kestrel", content, evidence: [0]}];
    const {registry, model, requests} = await scriptedRegistry([
        final({observations: [{note: "Kestrel uses a mica gate.", evidence: [0]}]}),
        final({edits}), final({accept: true}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    await memory.dream(ctx, {settings: memory.settings(), model: "offline/fixture"});

    const system = getCurrentSystemPrompt(requests[1].messages);
    assert.match(system, /\b2000\b/);
    assert.doesNotMatch(system, /\b2500\b/);
    assert.deepEqual(prompt(requests[2]).edits, edits);
    assert.equal(published(memory).wiki.pages[0].content, content);
});

test("a failed edit logs the violated constraint, not the dialogue, generated content or private source", async t => {
    const {root, main} = fixture(t);
    main.appendMessage({role: "user", timestamp: 1, content: "private dialogue"});
    const {registry, model} = await scriptedRegistry([
        final({observations: [{note: "private note", evidence: [0]}]}),
        final({edits: [{kind: "put", title: "private title", content: "private".padEnd(2501, "x"), evidence: [0]}]}),
    ]);
    const ctx = {modelRegistry: registry, model, sessionManager: main} as unknown as ExtensionToolContext;
    const memory = new MemoryRuntime(path.join(root, "memory"));
    const run = {settings: memory.settings(), model: "offline/fixture"};
    assert.match(await memory.dream(ctx, run), /1 failed \(1 edit schema\)/);
    const file = path.join(root, "logs", "dream-errors.log");
    const line = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(line, /private/);
    const record = JSON.parse(line);
    assert.equal(record.reason, "edit schema");
    assert.equal(record.position, 1);
    assert.equal(record.model, run.model);
    assert.deepEqual(record.issues, ["/edits/0/content maxLength 2500 (got 2501)"]);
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
