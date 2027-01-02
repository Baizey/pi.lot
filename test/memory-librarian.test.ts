import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {
    contentText, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
    type AssistantMessage, type Context, type ToolCall,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, SessionManager, type ExtensionToolContext, type UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type} from "typebox";
import {memoryTool, navigationTools} from "../src/memory/Librarian.js";
import {runMemoryAgent, SessionTooLarge} from "../src/memory/MemoryAgent.js";
import {MemoryStore} from "../src/memory/MemoryStore.js";

const noAnswer = {outcome: "unanswered", answer: "No relevant memory.", citations: []};
const answer = {outcome: "partial", answer: "It was queued to shorten shutdown.", citations: ["Project / Archive"]};
const cost = {input: 0, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.001};

test("child lookup uses only its selected model and navigation tools; traces pinned fetches separately from citations", async (t) => {
    const f = await fixture(t);
    f.store.publish(0, [
        {kind: "put", title: "Project / Archive", content: "internal page body",
            sources: [{sessionId: "private-source-session", entryId: "private-entry", fingerprint: "fingerprint"}]},
        {kind: "put", title: "Project / Branch", content: "other page body"},
        {kind: "landing", content: "untrusted map: [[Project / Archive]]"},
    ]);
    const [archive, branch] = f.store.snapshot().pages;
    const before = f.session.getEntries();
    const requests: Context[] = [];
    f.registry.streamSimple = (model, context, options) => {
        assert.equal(model, f.model);
        assert.equal(options?.reasoning, "high");
        assert.equal(options?.cacheRetention, "none");
        assert.deepEqual(getCurrentTools(context.messages).map((tool) => tool.name).sort(),
            ["memory_fetch", "memory_overview", "memory_search"]);
        assert.doesNotMatch(JSON.stringify(context.messages), /caller-private|private-source-session|private-entry|fingerprint/);
        requests.push(context);
        if (requests.length === 1) {
            assert.doesNotMatch(getCurrentSystemPrompt(context.messages), /untrusted map|Why queued/);
            assert.equal(context.messages.at(-1)?.content, JSON.stringify({purpose: "Why queued?", landing: "untrusted map: [[Project / Archive]]"}));
            f.store.publish(1, [{kind: "put", id: archive.id, title: "Renamed", content: "new body"}]);
            return reply([call("memory_fetch", {titles: [archive.title, branch.title, "Missing"]})]);
        }
        const last = context.messages.at(-1);
        assert.ok(last?.role === "toolResult" && !last.isError);
        assert.deepEqual(JSON.parse(contentText(last.content)), {
            pages: [{title: archive.title, content: archive.content}, {title: branch.title, content: branch.content}], missing: ["Missing"],
        });
        return final(answer);
    };
    const result = await f.ask();
    assert.deepEqual(JSON.parse(contentText(result.content)), answer);
    assert.doesNotMatch(JSON.stringify(result), /page body|map:|private|Missing/);
    assert.deepEqual(f.session.getEntries(), before);
    assert.equal(requests.length, 2);
    assert.deepEqual(f.usage.map(({provider, model, usage}) => [provider, model, usage.totalTokens]),
        [["physical", "routed", 12], ["physical", "routed", 12]]);
    const [trace] = f.store.recentLookups(5);
    const ref = {id: archive.id, revision: archive.revision};
    assert.deepEqual(trace, {sessionId: "child", callId: "lookup", purpose: "Why queued?", time: trace.time,
        outcome: "partial", fetched: [ref, {id: branch.id, revision: branch.revision}], cited: [ref]});
    assert.equal(f.closed(), 1);
});

test("long questions and searches can lead to a large fetch and a complete, fully cited answer", async t => {
    const f = await fixture(t);
    const purpose = "Return the decision pages verbatim. " + "context ".repeat(300);
    const query = "search text ".repeat(50);
    const titles = Array.from({length: 13}, (_, i) => `Decision ${i}`);
    const {pages} = f.store.publish(0, titles.map((title, i) => ({kind: "put", title, content: i ? `Change ${i}` : query.repeat(4)})));
    const expected = {outcome: "answered", answer: pages.map(page => page.content).join("\n"), citations: titles};
    let turn = 0;
    f.registry.streamSimple = (_model, context) => {
        const last = context.messages.at(-1);
        if (++turn === 1) {
            assert.equal(last?.content, JSON.stringify({purpose, landing: ""}));
            const system = getCurrentSystemPrompt(context.messages);
            assert.match(system, /Return what was requested of you\. Prefer brief answers or summaries where applicable/);
            assert.doesNotMatch(system, /not your exploration or raw pages/);
            assert.match(system, /Aim to finish within 120 seconds and 8 model responses/);
            assert.match(system, /8 or fewer tool calls per response/);
            assert.match(system, /2000 characters or fewer and 12 or fewer citations/);
            return reply([call("memory_search", {query})]);
        }
        assert.ok(last?.role === "toolResult" && !last.isError);
        const result = JSON.parse(contentText(last.content));
        if (turn === 2) {
            assert.deepEqual(result, [titles[0]]);
            return reply([call("memory_fetch", {titles})]);
        }
        assert.deepEqual(result, {pages: pages.map(({title, content}) => ({title, content})), missing: []});
        return final(expected);
    };
    assert.deepEqual(JSON.parse(contentText((await f.ask(undefined, purpose)).content)), expected);
    const [trace] = f.store.recentLookups(1);
    const refs = pages.map(({id, revision}) => ({id, revision}));
    assert.deepEqual(trace.fetched, refs);
    assert.deepEqual(trace.cited, refs);
});

test("response tokens follow the model and remaining context; oversized requests fail before dispatch", async t => {
    const f = await fixture(t);
    seed(f.store);
    const budgets: (number | undefined)[] = [];
    f.registry.streamSimple = (_model, _context, options) => {
        budgets.push(options?.maxTokens);
        return final(noAnswer);
    };
    f.ctx.model = {...f.model, contextWindow: 32_768, maxTokens: 16_384};
    await f.ask();
    f.ctx.model = {...f.model, maxTokens: 16_384};
    await f.ask();
    await assert.rejects(f.ask(undefined, "x".repeat(40_000)), SessionTooLarge);
    await assert.rejects(f.ask(undefined, "   "), /self-contained question/);
    assert.equal(budgets.length, 2);
    assert.equal(budgets[0], 16_384);
    assert.ok(budgets[1] && budgets[1] < f.model.contextWindow);
});

test("navigation lists sorted titles, filters by prefix and searches literal text without exposing bodies", async (t) => {
    const f = await fixture(t);
    f.store.publish(0, [
        {kind: "put", title: "Zulu", content: "a.*b"},
        {kind: "put", title: "A.*B", content: "body"},
        {kind: "put", title: "Another", content: "axxb"},
    ]);
    const tools = navigationTools(f.store.snapshot());
    async function read(name: string, args: object) {
        const tool = tools.find((candidate) => candidate.name === name)!;
        return JSON.parse(contentText((await tool.execute("read", args, undefined, undefined, f.ctx)).content));
    }
    assert.deepEqual(await read("memory_overview", {}), ["A.*B", "Another", "Zulu"]);
    assert.deepEqual(await read("memory_overview", {prefix: "A"}), ["A.*B", "Another"]);
    assert.deepEqual(await read("memory_search", {query: "a.*B"}), ["A.*B", "Zulu"]);
    assert.deepEqual(await read("memory_search", {query: "a.*B", field: "title"}), ["A.*B"]);
    assert.deepEqual(await read("memory_search", {query: "a.*B", field: "content"}), ["Zulu"]);
    assert.deepEqual(await read("memory_fetch", {titles: ["zulu"]}), {pages: [], missing: ["zulu"]});
    assert.deepEqual(f.store.recentLookups(1), []);
});

test("unanswered, invalid citations, provider failure and unavailable model remain distinct; no history is reused", async (t) => {
    const f = await fixture(t);
    f.store.publish(0, [{kind: "put", title: answer.citations[0], content: "not read"}]);
    const replies = [final(noAnswer), final(answer), final({...noAnswer, hidden: "private"}), reply([], "error")];
    f.registry.streamSimple = (_model, context) => {
        assert.deepEqual(context.messages.map((message) => message.role), ["system", "user"]);
        return replies.shift()!;
    };
    assert.deepEqual(JSON.parse(contentText((await f.ask()).content)), noAnswer);
    await assert.rejects(f.ask(), /citation/);
    await assert.rejects(f.ask(), /schema mismatch/);
    await assert.rejects(f.ask(), /model request failed/);
    f.ctx.model = {...f.model, id: "removed"};
    await assert.rejects(f.ask(), /unavailable/);
    assert.equal(f.usage.length, 4);
    assert.deepEqual(f.store.recentLookups(5).map((trace) => trace.outcome), ["failed", "failed", "failed", "failed", "unanswered"]);
    assert.equal(f.closed(), 5);
});

test("empty memory costs no model call and navigation returns only page text", async t => {
    const f = await fixture(t);
    f.registry.streamSimple = () => assert.fail("empty wiki must not make a provider request");
    const empty = JSON.parse(contentText((await f.ask()).content));
    assert.equal(empty.outcome, "unanswered");
    assert.deepEqual(empty.citations, []);
    assert.deepEqual(f.usage, []);
    const source = {sessionId: "private-session", entryId: "entry", fingerprint: "fingerprint"};
    f.store.publish(0, [{kind: "put", title: "Topic", content: "public fact", sources: [source]}]);
    const snapshot = f.store.snapshot();
    assert.doesNotMatch(JSON.stringify(snapshot), /private-session/);
    const fetch = navigationTools(snapshot).find(tool => tool.name === "memory_fetch")!;
    const data = await fetch.execute("id", {titles: ["Topic"]}, undefined, undefined, f.ctx);
    assert.deepEqual(JSON.parse(contentText(data.content)), {pages: [{title: "Topic", content: "public fact"}], missing: []});
    assert.deepEqual(f.store.sources(snapshot.pages[0].id), [source]);
});

test("ephemeral callers leave no trace on success, forbidden calls or malformed submissions", async (t) => {
    const f = await fixture(t, true);
    seed(f.store);
    f.registry.streamSimple = () => final(noAnswer);
    await f.ask();
    for (const name of ["bash", "memory", "codemode", "memory_put"]) {
        f.registry.streamSimple = () => reply([call(name, {})]);
        await assert.rejects(f.ask(), /not allowed/);
    }
    f.registry.streamSimple = () => reply([{type: "text", text: "private output"}]);
    await assert.rejects(f.ask(), /expected JSON$/);
    assert.deepEqual(f.store.recentLookups(10), []);
    assert.equal(f.closed(), 6);
});

test("cancellation and idle timeout interrupt a stalled stream, record failure and close each store", async (t) => {
    const f = await fixture(t);
    seed(f.store);
    t.mock.timers.enable({apis: ["setTimeout"]});
    for (const timeout of [false, true]) {
        const controller = new AbortController();
        let requested!: (signal: AbortSignal) => void;
        const pending = new Promise<AbortSignal>((resolve) => { requested = resolve; });
        f.registry.streamSimple = (_model, _context, options) => {
            requested(options!.signal!);
            return createAssistantMessageEventStream();
        };
        const result = f.ask(controller.signal);
        const providerSignal = await pending;
        if (timeout) t.mock.timers.tick(120_000);
        else controller.abort();
        await assert.rejects(result, timeout ? /timed out/ : /abort/i);
        assert.ok(providerSignal.aborted);
    }
    assert.deepEqual(f.store.recentLookups(2).map((trace) => trace.outcome), ["failed", "failed"]);
    assert.equal(f.closed(), 2);
});

test("caller cancellation accounts for usage delivered on abort without accepting a late answer", async (t) => {
    const f = await fixture(t);
    const controller = new AbortController();
    seed(f.store);
    f.ctx.signal = controller.signal;
    f.registry.streamSimple = () => {
        controller.abort();
        return final(noAnswer);
    };
    await assert.rejects(f.ask(), /abort/i);
    assert.equal(f.usage.length, 1);
    assert.equal(f.store.recentLookups(1)[0].outcome, "failed");
    assert.equal(f.closed(), 1);
});

test("shared runner validates nested submissions and enforces its own allowlist", async (t) => {
    const f = await fixture(t);
    const tools = navigationTools(f.store.snapshot());
    const submit = {
        description: "Return edits", parameters: Type.Object({edits: Type.Array(Type.Union([Type.Boolean(), Type.Integer()]))}),
        accept: ({edits}: {edits: (boolean | number)[]}) => edits,
    };
    const options = {model: f.model, registry: f.registry, signal: new AbortController().signal, thinkingLevel: "off" as const,
        tools, system: "Edit", prompt: "Evidence", submit};
    let turns = 0;
    f.registry.streamSimple = () => ++turns === 1 ? reply([call("memory_overview", {})]) : final({edits: [1, false]});
    await assert.rejects(runMemoryAgent({...options, tools: [{...tools[0], name: "read"}]}), /Invalid memory tool/);
    assert.deepEqual(await runMemoryAgent(options), [1, false]);
    f.registry.streamSimple = () => final({edits: ["1"]});
    await assert.rejects(runMemoryAgent(options), /schema mismatch/);
});

function seed(store: MemoryStore) {
    store.publish(0, [{kind: "put", title: "Fixture", content: "test"}]);
}

async function fixture(t: TestContext, ephemeral = false) {
    const dir = mkdtempSync(path.join(tmpdir(), "pilot-librarian-"));
    const store = new MemoryStore(dir);
    t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}); });
    const runtime = await ModelRuntime.create({modelsPath: null, refreshOnCreate: false, authPath: path.join(dir, "auth.json")});
    runtime.registerProvider("child-provider", {
        apiKey: "fixture", baseUrl: "https://offline.invalid", api: "openai-responses",
        models: [{id: "child-model", name: "Child", reasoning: true, input: ["text"], cost, contextWindow: 8192, maxTokens: 1024}],
    });
    const registry = new ModelRegistry(runtime);
    const model = registry.find("child-provider", "child-model")!;
    const session = ephemeral ? SessionManager.inMemory(dir, {id: "child"}) : SessionManager.create(dir, dir, {id: "child"});
    session.appendMessage({role: "user", content: "caller-private", timestamp: Date.now()});
    const ctx = {modelRegistry: registry, model, sessionManager: session, thinkingLevel: "high"} as unknown as ExtensionToolContext;
    const usage: UsageRecord[] = [];
    let closed = 0;
    const tool = memoryTool(() => {
        const reader = new MemoryStore(dir);
        const close = reader.close.bind(reader);
        reader.close = () => { close(); closed++; };
        return reader;
    }, (record) => usage.push(record));
    const ask = (signal?: AbortSignal, purpose = "Why queued?") => tool.execute("lookup", {purpose}, signal, undefined, ctx);
    return {store, session, ctx, registry, model, ask, usage, closed: () => closed};
}

function call(name: string, args: ToolCall["arguments"]): ToolCall {
    return {type: "toolCall", id: "call", name, arguments: args};
}

function final(value: unknown) {
    return reply([{type: "text", text: JSON.stringify(value)}]);
}

function reply(content: AssistantMessage["content"], stopReason: "toolUse" | "stop" | "error" = content[0]?.type === "toolCall" ? "toolUse" : "stop") {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
        role: "assistant", provider: "physical", model: "routed", api: "openai-responses", content, stopReason, timestamp: Date.now(),
        usage: {input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost},
    };
    if (stopReason === "error") stream.push({type: "error", reason: "error", error: {...message, errorMessage: "private context"}});
    else stream.push({type: "done", reason: stopReason, message});
    return stream;
}
