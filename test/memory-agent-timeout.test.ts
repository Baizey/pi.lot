import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {
    createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context,
} from "@earendil-works/pi-ai";
import {ModelRegistry, ModelRuntime, type UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type} from "typebox";
import {
    InvalidMemorySubmission, MemoryAgentTimeout, runMemoryAgent, type MemoryAgentOptions,
} from "../src/memory/MemoryAgent.js";

const cost = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0};
const overview = {type: "toolCall", id: "call", name: "memory_overview", arguments: {}} as const;

test("dream progress renews idle time; navigation starts a fresh response with its own cap", async t => {
    const f = await fixture(t);
    const result = f.run("edit");
    await setImmediate();
    await f.delta(100_000, "thinking_delta");
    await f.delta(100_000, "toolcall_delta");
    t.mock.timers.tick(100_000);
    f.finish("toolUse", [overview]);
    await setImmediate();
    assert.equal(f.signals.length, 2);
    for (let i = 0; i < 3; i++) await f.delta(100_000, "text_delta");
    t.mock.timers.tick(100_000);
    f.finish("stop");
    assert.equal(await result, true);
    assert.deepEqual(f.usage.map(record => record.usage.totalTokens), [11, 11]);
    t.mock.timers.tick(600_000);
    assert.ok(f.signals.every(signal => !signal.aborted));
});

test("dream navigation stays available past the former maximum without a forced final turn", async t => {
    const f = await fixture(t);
    const result = f.run("edit");
    await setImmediate();
    for (let i = 0; i < 33; i++) {
        f.finish("toolUse", [{...overview, id: `lookup-${i}`}]);
        await setImmediate();
    }
    for (const {context, toolChoice} of f.requests) {
        assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name), [overview.name]);
        assert.equal(toolChoice, undefined);
        assert.doesNotMatch(getCurrentSystemPrompt(context.messages), /Submit the final JSON now|model responses/);
    }
    f.finish("stop");
    assert.equal(await result, true);
    assert.equal(f.executions(), 33);
    assert.equal(f.requests.length, 34);
    assert.equal(f.usage.length, 34);
});

test("dreams without navigation request final JSON immediately", async t => {
    const f = await fixture(t);
    const result = f.run("edit", false);
    await setImmediate();
    const {messages} = f.requests[0].context;
    assert.deepEqual(getCurrentTools(messages), []);
    assert.match(getCurrentSystemPrompt(messages), /Submit the final JSON now/);
    assert.doesNotMatch(getCurrentSystemPrompt(messages), /model responses/);
    f.finish("stop");
    assert.equal(await result, true);
});

test("signed commentary cannot contaminate the final submission or bypass its schema", async t => {
    const f = await fixture(t);
    for (const text of ["true", "42"]) {
        const result = f.run("compress", false);
        await setImmediate();
        f.finish("stop", [
            {type: "text", text: "Checking the evidence", textSignature: JSON.stringify({v: 1, id: "msg_1", phase: "commentary"})},
            {type: "text", text, textSignature: JSON.stringify({v: 1, id: "msg_2", phase: "final_answer"})},
        ]);
        if (text === "true") assert.equal(await result, true);
        else await assert.rejects(result, {reason: "schema"});
    }
});

test("an empty delta does not extend a stalled dream response, even without provider cooperation", async t => {
    const f = await fixture(t);
    const result = f.run("read");
    await setImmediate();
    await f.delta(80_000, "thinking_delta");
    await f.delta(80_000, "text_delta", "");
    t.mock.timers.tick(39_999);
    assert.equal(f.signals[0].aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(result, error => error instanceof MemoryAgentTimeout && error.phase === "read");
    assert.equal(f.signals[0].aborted, true);
    f.finish("stop");
    await setImmediate();
    assert.deepEqual(f.usage, []);
    assert.equal(f.signals.length, 1);
});

test("a trickling dream response stops at ten minutes and accounts for final usage on abort", async t => {
    const f = await fixture(t);
    const result = f.run("compress");
    await setImmediate();
    f.signals[0].addEventListener("abort", () => f.finish("aborted"));
    for (let i = 0; i < 5; i++) await f.delta(100_000, "thinking_delta");
    t.mock.timers.tick(99_999);
    assert.equal(f.signals[0].aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(result, error => error instanceof MemoryAgentTimeout && error.phase === "compress");
    assert.equal(f.usage.length, 1);
    assert.equal(f.signals.length, 1);
});

test("caller cancellation keeps its own reason and counts a simultaneous final response without accepting it", async t => {
    const f = await fixture(t);
    const result = f.run("edit");
    await setImmediate();
    await f.delta(90_000, "text_delta");
    const reason = new Error("caller stopped");
    f.controller.abort(reason);
    f.finish("stop");
    await assert.rejects(result, error => error === reason);
    assert.equal(f.signals[0].reason, reason);
    assert.equal(f.usage.length, 1);
});

test("librarian can make more than eight calls per response and navigate past eight responses", async t => {
    const f = await fixture(t);
    const result = f.run();
    await setImmediate();
    f.finish("toolUse", Array.from({length: 9}, (_, i) => ({...overview, id: `batch-${i}`})));
    await setImmediate();
    for (let i = 0; i < 8; i++) {
        f.finish("toolUse", [{...overview, id: `next-${i}`}]);
        await setImmediate();
    }
    assert.equal(f.requests[9].toolChoice, undefined);
    assert.equal(getCurrentTools(f.requests[9].context.messages).length, 1);
    f.finish("stop");
    assert.equal(await result, true);
    assert.equal(f.executions(), 17);
    assert.equal(f.usage.length, 10);
});

test("librarian navigation and streaming renew idle time without an overall or dream response cap", async t => {
    const f = await fixture(t);
    const result = f.run();
    await setImmediate();
    t.mock.timers.tick(100_000);
    f.finish("toolUse", [overview]);
    await setImmediate();
    await f.delta(100_000, "thinking_delta");
    for (let i = 0; i < 6; i++) await f.delta(100_000, "text_delta");
    f.finish("stop");
    assert.equal(await result, true);
    assert.equal(f.usage.length, 2);
    t.mock.timers.tick(120_000);
    assert.ok(f.signals.every(signal => !signal.aborted));
});

test("a librarian stalls after two minutes without meaningful progress", async t => {
    const f = await fixture(t);
    const result = f.run();
    await setImmediate();
    await f.delta(90_000, "toolcall_delta");
    await f.delta(90_000, "text_delta", "");
    t.mock.timers.tick(29_999);
    assert.equal(f.signals[0].aborted, false);
    t.mock.timers.tick(1);
    await assert.rejects(result, error => error instanceof Error && !(error instanceof MemoryAgentTimeout)
        && error.message === "Memory agent timed out");
    assert.equal(f.signals[0].aborted, true);
    assert.equal(f.usage.length, 0);
});

test("submission failures report safe categories without echoing model output", async t => {
    const f = await fixture(t);
    for (const [reason, stop, content] of [
        ["format", "stop", {type: "text", text: "private"}],
        ["schema", "stop", {type: "text", text: '"private"'}],
        ["truncated", "length", {type: "text", text: "private"}],
        ["tool", "toolUse", {...overview, name: "private"}],
    ] as const) {
        const result = f.run("edit");
        await setImmediate();
        f.finish(stop, [content]);
        await assert.rejects(result, error => error instanceof InvalidMemorySubmission
            && error.reason === reason && !error.message.includes("private"));
    }
    assert.equal(f.usage.length, 4);
});

async function fixture(t: TestContext) {
    const runtime = await ModelRuntime.create({modelsPath: null, refreshOnCreate: false, credentials: {
        async read() { return undefined; }, async list() { return []; },
        async modify() { throw new Error("No writes"); }, async delete() { throw new Error("No writes"); },
    }});
    runtime.registerProvider("offline", {
        apiKey: "fixture", baseUrl: "https://offline.invalid", api: "openai-responses",
        models: [{id: "dream", name: "Dream", reasoning: true, input: ["text"], cost, contextWindow: 8192, maxTokens: 1024}],
    });
    const registry = new ModelRegistry(runtime);
    const model = registry.find("offline", "dream")!;
    const partial: AssistantMessage = {
        role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: 0,
        content: [], stopReason: "pending", usage: {input: 10, output: 1, totalTokens: 11, cacheRead: 0, cacheWrite: 0, cost},
    };
    const controller = new AbortController();
    const usage: UsageRecord[] = [];
    const signals: AbortSignal[] = [];
    const requests: {context: Context; toolChoice?: string}[] = [];
    let executions = 0;
    let stream: ReturnType<typeof createAssistantMessageEventStream>;
    registry.streamSimple = (_model, context, options) => {
        requests.push({context, toolChoice: options?.toolChoice});
        assert.equal(options?.maxRetries, 0);
        signals.push(options!.signal!);
        stream = createAssistantMessageEventStream();
        stream.push({type: "start", partial});
        return stream;
    };
    t.mock.timers.enable({apis: ["setTimeout"]});
    function run(dreamPhase?: MemoryAgentOptions<boolean>["dreamPhase"], navigation = true) {
        return runMemoryAgent({
            model, registry, signal: controller.signal, thinkingLevel: "medium", system: "Test", prompt: "Fixture",
            dreamPhase, onUsage: record => usage.push(record),
            tools: navigation ? [{
                name: "memory_overview", label: "List", description: "List", parameters: Type.Object({}),
                async execute() {
                    executions++;
                    return {content: [{type: "text", text: "[]"}], details: {}};
                },
            }] : [],
            submit: {description: "Return true", parameters: Type.Boolean(), accept: (input: boolean) => input},
        });
    }
    async function delta(ms: number, type: "thinking_delta" | "toolcall_delta" | "text_delta", delta = "x") {
        t.mock.timers.tick(ms);
        stream.push({type, contentIndex: 0, delta, partial});
        await setImmediate();
    }
    function finish(reason: "stop" | "length" | "toolUse" | "aborted", content: AssistantMessage["content"] = [{type: "text", text: "true"}]) {
        const message = {...partial, stopReason: reason, content};
        if (reason === "aborted") stream.push({type: "error", reason, error: message});
        else stream.push({type: "done", reason, message});
    }
    return {controller, usage, signals, requests, executions: () => executions, run, delta, finish};
}
