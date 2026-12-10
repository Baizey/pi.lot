import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {
    ModelRuntime,
    SessionManager,
    type ExtensionContext,
    type SessionMessageEntry,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type Message, type StreamOptions} from "@earendil-works/pi-ai";
import {stream as anthropicMessages} from "@earendil-works/pi-ai/api/anthropic-messages";
import {stream as codexResponses} from "@earendil-works/pi-ai/api/openai-codex-responses";
import {getBuiltinModel} from "@earendil-works/pi-ai/providers/all";
import {CHILD_SESSION_DIRECTORY} from "../src/sessions/ChildSessionStorage.js";
import {SdkSubagentSessionFactory} from "../src/subagents/SdkSubagentSession.js";
import {SubagentCoordinator} from "../src/subagents/SubagentCoordinator.js";
import {SubagentToolCatalog} from "../src/subagents/SubagentToolCatalog.js";
import {subagentToolResult} from "../src/subagents/SubagentToolResult.js";
import {getSessionRootId, SessionIdentity, SessionKind} from "../src/sessions/SessionIdentity.js";
import {SubagentReasoningAmount, SubagentReasoningSkill} from "../src/subagents/SubagentReasoning.js";
import type {SubagentChildSession, SubagentSessionRequest} from "../src/subagents/types.js";

const provider = "pilot-persistence-test";
const modelId = "offline";
const toolOutput = `tool-start:${"x".repeat(55_000)}:tool-end`;
const answer = `answer-start:${"y".repeat(55_000)}:answer-end`;
const cost = {input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03};

test("SDK subagents save complete ordinary Pi sessions across follow-ups and disposal", async (t) => {
    const fixture = await persistenceFixture(t);
    const request = fixture.request("subagent-history");
    const probe: ToolDefinition = {
        name: "persistence_probe",
        label: "persistence probe",
        description: "Return a large result to verify full history storage",
        parameters: {type: "object", properties: {}},
        async execute() {
            return {content: [{type: "text", text: toolOutput}], details: {persisted: true}};
        },
    };
    const child = await fixture.create(request, [probe]);
    assert.deepEqual(await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)), [],
        "setup alone follows Pi's lazy session-file creation");

    assert.equal(await child.prompt("use probe", new AbortController().signal), answer);
    assert.equal(await child.prompt("follow-up question", new AbortController().signal), "reply:follow-up question");
    child.dispose();

    const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === request.agentIdentifier);
    assert.ok(info, "the transcript is still readable as a native Pi session");
    assert.deepEqual((await SessionManager.list(fixture.cwd, fixture.sessionDir)).map(({id}) => id), [fixture.parent.getSessionId()]);
    assert.deepEqual((await SessionManager.listAll(fixture.sessionDir)).map(({id}) => id), [fixture.parent.getSessionId()]);
    assert.equal(SessionManager.continueRecent(fixture.cwd, fixture.sessionDir).getSessionId(), fixture.parent.getSessionId());
    assert.equal(info.name, "Subagent: persistence tester");
    assert.equal(info.parentSessionPath, fixture.parent.getSessionFile());
    assert.equal(info.firstMessage, "use probe");
    const stored = SessionManager.open(info.path);
    assert.equal(stored.getSessionId(), request.agentIdentifier);
    assert.equal(stored.getCwd(), fixture.cwd);
    const metadata = stored.getEntries().find((entry) => entry.type === "custom"
        && entry.customType === "pilot.subagent");
    assert.ok(metadata?.type === "custom");
    assert.deepEqual(metadata.data, {
        version: 1, sessionId: request.agentIdentifier,
        parentAgentIdentifier: fixture.parent.getSessionId(),
        rootSessionId: fixture.parent.getSessionId(), kind: "subagent",
    });
    assert.ok(stored.getEntries().some((entry) => entry.type === "model_change"
        && entry.provider === provider && entry.modelId === modelId));
    assert.ok(stored.getEntries().some((entry) => entry.type === "thinking_level_change"
        && entry.thinkingLevel === "medium"));

    const messages = sessionMessages(stored);
    assert.deepEqual(messages.map((message) => message.role), [
        "system", "user", "assistant", "toolResult", "assistant", "user", "assistant",
    ]);
    const system = messages[0]!;
    assert.equal(system.role, "system");
    assert.match(JSON.stringify(system), /PERSISTED_CHILD_INSTRUCTIONS/);
    assert.match(JSON.stringify(system), /persistence_probe/);
    const toolCall = messages[2]!;
    assert.equal(toolCall.role, "assistant");
    assert.deepEqual(toolCall.content, [
        {type: "thinking", thinking: "inspect the delegated evidence", thinkingSignature: "signature"},
        {type: "toolCall", id: "probe-call", name: "persistence_probe", arguments: {}},
    ]);
    const result = messages[3]!;
    assert.equal(result.role, "toolResult");
    assert.deepEqual(result.content, [{type: "text", text: toolOutput}]);
    assert.deepEqual(result.details, {persisted: true});
    const response = messages[4]!;
    assert.equal(response.role, "assistant");
    assert.deepEqual(response.content, [{type: "text", text: answer}]);
    assert.equal(response.usage.totalTokens, 30);
    assert.deepEqual(stored.buildSessionContext().messages, messages,
        "the native manager reconstructs the complete stored conversation");
    const usage = fixture.usage();
    assert.equal(usage.length, 3, "every model request counts once, including the tool call and follow-up");
    for (const entry of usage) {
        assert.equal(entry.kind, "subagent");
        assert.equal(entry.provider, provider);
        assert.equal(entry.model, modelId);
        assert.equal(entry.usage.cost.total, 0.03);
    }
    assert.deepEqual(SessionManager.open(fixture.parent.getSessionFile()!).getEntries()
        .filter((entry) => entry.type === "usage"), usage, "cost survives reopening the root");
    assert.ok(fixture.parent.buildSessionContext().messages.every((message) => message.role !== "assistant"),
        "child usage does not enter the root conversation");
});

test("delivered mid-run steering is stored in the child's normal conversation", async (t) => {
    const fixture = await persistenceFixture(t);
    const request = fixture.request("subagent-steering");
    let child!: SubagentChildSession;
    const probe: ToolDefinition = {
        name: "persistence_probe", label: "steering probe", description: "Accept steering during a tool call",
        parameters: {type: "object", properties: {}},
        async execute() {
            assert.equal(await child.steer("steering task"), true);
            return {content: [{type: "text", text: "probe result"}], details: undefined};
        },
    };
    child = await fixture.create(request, [probe]);
    assert.equal(await child.prompt("use probe", new AbortController().signal), "reply:steering task");
    child.dispose();
    const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === request.agentIdentifier);
    assert.ok(info);
    const messages = sessionMessages(SessionManager.open(info.path));
    assert.deepEqual(messages.filter((message) => message.role === "user")
        .map((message) => textContent(message.content)), ["use probe", "steering task"]);
});

test("a persistent root's allocated filename enables storage even before its first message", async (t) => {
    const fixture = await persistenceFixture(t);
    const parentFile = fixture.parent.newSession({id: "parent-without-history"});
    assert.ok(parentFile);
    assert.ok(!existsSync(parentFile));
    const request = fixture.request("subagent-before-root-history");
    const child = await fixture.create(request);
    await child.prompt("child task", new AbortController().signal);
    child.dispose();
    const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === request.agentIdentifier);
    assert.ok(info);
    assert.equal(info.parentSessionPath, parentFile);
    assert.ok(!existsSync(parentFile));
});

test("nested subagent sessions link to their immediate parent and keep the actual child cwd", async (t) => {
    const fixture = await persistenceFixture(t);
    const firstRequest = fixture.request("subagent-parent");
    const first = await fixture.create(firstRequest);
    await first.prompt("parent task", new AbortController().signal);
    const otherCwd = path.join(fixture.directory, "other-project");
    mkdirSync(otherCwd);
    const nestedRequest = fixture.request("subagent-nested", {
        parentAgentIdentifier: firstRequest.agentIdentifier,
        cwd: otherCwd,
    });
    const nested = await fixture.create(nestedRequest);
    await nested.prompt("nested task", new AbortController().signal);
    first.dispose();
    nested.dispose();

    const firstInfo = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === firstRequest.agentIdentifier);
    const nestedInfo = (await SessionManager.list(otherCwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === nestedRequest.agentIdentifier);
    assert.ok(firstInfo);
    assert.ok(nestedInfo);
    assert.equal(path.dirname(nestedInfo.path), path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY),
        "nested transcripts share the root's child storage across workspaces");
    assert.equal(fixture.usage().length, 2, "nested work is counted once in the root");
    const stored = SessionManager.open(nestedInfo.path);
    assert.equal(stored.getHeader()?.parentSession, firstInfo.path);
    assert.equal(stored.getCwd(), otherCwd);
    const metadata = stored.getEntries().find((entry) => entry.type === "custom"
        && entry.customType === "pilot.subagent");
    assert.ok(metadata?.type === "custom");
    assert.deepEqual(metadata.data, {
        version: 1, sessionId: nestedRequest.agentIdentifier,
        parentAgentIdentifier: firstRequest.agentIdentifier,
        rootSessionId: fixture.parent.getSessionId(), kind: "subagent",
    });
});

test("new child kind comes from creation intent, not its identifier prefix", async (t) => {
    const fixture = await persistenceFixture(t);
    for (const [id, archiveKind, expected] of [
        ["policy-approver-not-a-reviewer", undefined, SessionKind.Subagent],
        ["explicit-reviewer", SessionKind.PolicyApprover, SessionKind.PolicyApprover],
    ] as const) {
        const child = await fixture.create(fixture.request(id, {archiveKind}));
        await child.prompt("child task", new AbortController().signal);
        child.dispose();
        const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY))).find((session) => session.id === id);
        assert.ok(info);
        const stored = SessionManager.open(info.path);
        assert.equal(SessionIdentity.fromManager(stored).childKind, expected);
        assert.equal(getSessionRootId(stored), fixture.parent.getSessionId());
        const metadata = stored.getEntries().find((entry) => entry.type === "custom"
            && entry.customType === "pilot.subagent");
        assert.ok(metadata?.type === "custom");
        assert.deepEqual(metadata.data, {
            version: 1, sessionId: id, parentAgentIdentifier: fixture.parent.getSessionId(),
            rootSessionId: fixture.parent.getSessionId(), kind: expected,
        });
    }
});

test("a resumed bound child preserves the original archive family for new descendants", async (t) => {
    const fixture = await persistenceFixture(t);
    const firstId = "subagent-resumed-root";
    const first = await fixture.create(fixture.request(firstId));
    await first.prompt("first task", new AbortController().signal);
    first.dispose();
    const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY))).find((session) => session.id === firstId);
    assert.ok(info);
    const resumed = SessionManager.open(info.path);
    const factory = new SdkSubagentSessionFactory({sessionManager: resumed} as unknown as ExtensionContext);
    const nestedId = "subagent-after-resume";
    const nested = await factory.create(fixture.request(nestedId, {parentAgentIdentifier: firstId}), [], new AbortController().signal);
    try {
        await nested.prompt("nested task", new AbortController().signal);
    } finally {
        nested.dispose();
    }
    const nestedInfo = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY))).find((session) => session.id === nestedId);
    assert.ok(nestedInfo);
    const metadata = SessionManager.open(nestedInfo.path).getEntries().find((entry) => entry.type === "custom"
        && entry.customType === "pilot.subagent");
    assert.ok(metadata?.type === "custom");
    assert.deepEqual(metadata.data, {
        version: 1, sessionId: nestedId, parentAgentIdentifier: firstId,
        rootSessionId: fixture.parent.getSessionId(), kind: SessionKind.Subagent,
    });
});

for (const ephemeral of [false, true]) {
    test(`unresolved archive ancestry does not block children or policy reviewers (ephemeral=${ephemeral})`, async (t) => {
        const fixture = await persistenceFixture(t, {ephemeral});
        fixture.parent.newSession({id: "subagent-resumed-legacy"});
        fixture.parent.appendCustomEntry("pilot.subagent", {parentAgentIdentifier: "unavailable-original-root"});
        fixture.parent.appendMessage({role: "user", content: "resumed legacy task", timestamp: Date.now()});
        for (const archiveKind of [SessionKind.Subagent, SessionKind.PolicyApprover] as const) {
            const id = `${archiveKind}-from-unresolved-parent`;
            const child = await fixture.create(fixture.request(id, {archiveKind}));
            assert.equal(await child.prompt("child task", new AbortController().signal), "reply:child task");
            child.dispose();
            if (ephemeral) continue;
            const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY))).find((session) => session.id === id);
            assert.ok(info);
            const stored = SessionManager.open(info.path);
            assert.equal(SessionIdentity.fromManager(stored).childKind, archiveKind);
            assert.equal(getSessionRootId(stored), undefined);
            const metadata = stored.getEntries().find((entry) => entry.type === "custom"
                && entry.customType === "pilot.subagent");
            assert.ok(metadata?.type === "custom");
            assert.deepEqual(metadata.data, {version: 1, sessionId: id,
                parentAgentIdentifier: fixture.parent.getSessionId(), kind: archiveKind});
        }
        if (ephemeral) assert.ok(!existsSync(fixture.sessionDir));
    });
}

test("conflicting archive bookkeeping does not disable delegation or policy review", async (t) => {
    const fixture = await persistenceFixture(t);
    const id = fixture.parent.getSessionId();
    fixture.parent.appendCustomEntry("pilot.archive", {version: 1, sessionId: id,
        kind: SessionKind.Main, rootSessionId: id});
    fixture.parent.appendCustomEntry("pilot.subagent", {version: 1, sessionId: id,
        kind: SessionKind.Subagent, parentAgentIdentifier: "older-parent", rootSessionId: "older-root"});
    for (const archiveKind of [SessionKind.Subagent, SessionKind.PolicyApprover] as const) {
        const child = await fixture.create(fixture.request(`${archiveKind}-after-conflict`, {archiveKind}));
        assert.equal(await child.prompt("child task", new AbortController().signal), "reply:child task");
        child.dispose();
    }
});

test("ephemeral parents keep both direct and nested child sessions ephemeral", async (t) => {
    const fixture = await persistenceFixture(t, {ephemeral: true});
    t.mock.method(SessionManager, "create", () => {
        throw new Error("ephemeral children must not create persistent session managers");
    });
    const request = fixture.request("subagent-ephemeral");
    const child = await fixture.create(request);
    assert.equal(await child.prompt("ephemeral task", new AbortController().signal), "reply:ephemeral task");
    const nested = await fixture.create(fixture.request("subagent-ephemeral-nested", {
        parentAgentIdentifier: request.agentIdentifier,
    }));
    assert.equal(await nested.prompt("nested ephemeral task", new AbortController().signal), "reply:nested ephemeral task");
    child.dispose();
    nested.dispose();
    assert.ok(!existsSync(fixture.sessionDir));
});

test("failed and interrupted first turns retain their prompts and terminal assistant messages", async (t) => {
    const fixture = await persistenceFixture(t);
    const failedRequest = fixture.request("subagent-failed");
    const failed = await fixture.create(failedRequest);
    await assert.rejects(failed.prompt("fail", new AbortController().signal), /intentional provider failure/);
    failed.dispose();
    const failedInfo = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === failedRequest.agentIdentifier);
    assert.ok(failedInfo);
    const failedMessages = sessionMessages(SessionManager.open(failedInfo.path));
    assert.ok(failedMessages.some((message) => message.role === "user" && textContent(message.content) === "fail"));
    assert.ok(failedMessages.some((message) => message.role === "assistant" && message.stopReason === "error"));

    const interruptedRequest = fixture.request("subagent-interrupted");
    const interrupted = await fixture.create(interruptedRequest);
    const controller = new AbortController();
    const prompting = interrupted.prompt("wait for abort", controller.signal);
    await fixture.waiting;
    const interruptedInfo = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === interruptedRequest.agentIdentifier);
    assert.ok(interruptedInfo, "the initial prompt is on disk before the model completes");
    assert.ok(sessionMessages(SessionManager.open(interruptedInfo.path))
        .some((message) => message.role === "user" && textContent(message.content) === "wait for abort"));
    controller.abort();
    await assert.rejects(prompting, /aborted/);
    interrupted.dispose();
    const interruptedMessages = sessionMessages(SessionManager.open(interruptedInfo.path));
    assert.ok(interruptedMessages.some((message) => message.role === "assistant" && message.stopReason === "aborted"));
    assert.ok(!interruptedMessages.some((message) => message.role === "assistant" && message.stopReason === "pending"));
    assert.equal(fixture.usage().length, 2, "reported usage from failed and aborted requests is not discarded");
});

test("a child that stops without answer text only reports tool narration as progress", async (t) => {
    const probe: ToolDefinition = {
        name: "probe", label: "Probe", description: "Read a value",
        parameters: {type: "object", properties: {}},
        async execute() { return {content: [{type: "text", text: "value"}], details: {}}; },
    };
    const fixture = await persistenceFixture(t, {ephemeral: true, replies: [
        {stopReason: "toolUse", content: [
            {type: "text", text: "Opening the file"},
            {type: "toolCall", id: "read-value", name: probe.name, arguments: {}},
        ]},
        {stopReason: "stop", content: [{type: "thinking", thinking: "internal note"}]},
        {stopReason: "stop", content: [{type: "text", text: " \n "}]},
        {stopReason: "stop", content: [{type: "text", text: "    formatted answer\n"}]},
    ]});
    const child = await fixture.create(fixture.request("subagent-empty-answer"), [probe]);
    const updates: string[] = [];
    const signal = new AbortController().signal;
    const output = await child.prompt("Inspect", signal, (update) => {
        if (update.output !== undefined) updates.push(update.output);
    });

    assert.ok(updates.includes("Opening the file"));
    assert.equal(output, "[Subagent returned no answer text.]");
    assert.equal(updates.at(-1), output);
    assert.equal(await child.prompt("Give the result", signal), output);
    assert.equal(await child.prompt("Try again", signal), "    formatted answer\n");
    assert.equal(fixture.modelRequests(), 4);
});

test("model output limits leave a child idle with its partial final answer and a visible status", async (t) => {
    const probe: ToolDefinition = {
        name: "probe", label: "Probe", description: "Read a value",
        parameters: {type: "object", properties: {}},
        async execute() { return {content: [{type: "text", text: "value"}], details: {}}; },
    };
    const fixture = await persistenceFixture(t, {ephemeral: true, replies: [
        {stopReason: "toolUse", content: [
            {type: "text", text: "Opening the file"},
            {type: "toolCall", id: "read-value", name: probe.name, arguments: {}},
        ]},
        {stopReason: "length", content: [{type: "thinking", thinking: "hidden text"}]},
        {stopReason: "length", content: [{type: "text", text: "The first value was"}]},
        {stopReason: "stop", content: [{type: "text", text: "The first value was 42."}]},
    ]});
    const coordinator = new SubagentCoordinator(fixture.factory, new SubagentToolCatalog({
        builtins: () => [probe], mcp: () => [], delegate: () => [],
    }), {registerPolicyPrincipal() {}, removePolicyPrincipal() {}, setPolicyApprovalWaitScope() {}});
    t.after(() => coordinator.close());
    const {job} = await coordinator.spawn(fixture.request("test-child"));
    const [empty] = await coordinator.status([job.id], 5);
    assert.ok(empty && empty.status === "idle");
    assert.match(empty.output!, /output limit/);
    assert.doesNotMatch(empty.output!, /Opening the file|hidden text/);
    assert.match(subagentToolResult([empty], {tree: true}).content.find((part) => part.type === "text")!.text, /output limit/);
    assert.equal(fixture.modelRequests(), 2);

    await coordinator.message(job.id, "Return the value");
    const [partial] = await coordinator.status([job.id], 5);
    assert.ok(partial && partial.status === "idle");
    assert.match(partial.output!, /^The first value was\n\n.*output limit/);
    assert.match(subagentToolResult([partial], {tree: true}).content.find((part) => part.type === "text")!.text, /output limit/);
    assert.equal(fixture.modelRequests(), 3);

    await coordinator.message(job.id, "Continue");
    const [finished] = await coordinator.status([job.id], 5);
    assert.equal(finished?.output, "The first value was 42.");
    assert.equal(finished?.turns, 3);
    assert.equal(fixture.modelRequests(), 4);
});

test("SDK child clock preserves provider prefixes through tool calls and follow-ups", async (t) => {
    const start = Date.now();
    let now = start;
    let remainingMs = 180_000;
    t.mock.method(Date, "now", () => now);
    const requests: Message[][] = [];
    const toolCompletionTimes = [1_000, 590_000, 596_000];
    const probe: ToolDefinition = {
        name: "probe", label: "Probe", description: "Read a value",
        parameters: {type: "object", properties: {}},
        executionMode: "sequential",
        async execute() {
            remainingMs -= 1000;
            now = start + toolCompletionTimes.shift()!;
            return {content: [{type: "text", text: "value"}], details: {}};
        },
    };
    const fixture = await persistenceFixture(t, {
        onRequest: (messages) => requests.push(structuredClone(messages)),
        replies: [
            {stopReason: "toolUse", content: [{type: "toolCall", id: "first", name: probe.name, arguments: {}}]},
            {stopReason: "toolUse", content: [
                {type: "toolCall", id: "second", name: probe.name, arguments: {}},
                {type: "toolCall", id: "third", name: probe.name, arguments: {}},
            ]},
            {stopReason: "stop", content: [{type: "text", text: "done"}]},
            {stopReason: "stop", content: [{type: "text", text: "follow-up done"}]},
        ],
    });
    const child = await fixture.create(fixture.request("subagent-clock", {
        timeoutSeconds: 180,
        timeBudget: {conversationExpiresAt: start + 600_000, remainingTurnMs: () => remainingMs},
    }), [probe]);
    const signal = new AbortController().signal;
    assert.equal(await child.prompt("Inspect", signal), "done");
    remainingMs = 180_000;
    assert.equal(await child.prompt("Follow up", signal), "follow-up done");

    assert.equal(requests.length, 4, "readings never trigger an extra model call");
    for (let index = 1; index < requests.length; index++) {
        const previous = requests[index - 1]!;
        assert.deepEqual(requests[index]!.slice(0, previous.length), previous);
        assert.equal(requests[index]![previous.length]?.role, "assistant");
    }
    const readings = requests.map((messages) => messages.filter((message) => message.role === "user")
        .map((message) => textContent(message.content)).filter((text) => text.startsWith("pi.lot clock at ")));
    assert.deepEqual(readings.map((turn) => turn.length), [1, 1, 2, 3]);
    assert.match(readings[0]![0]!, /~3min execution time remaining on this 180s turn/);
    assert.doesNotMatch(readings[0]![0]!, /Conversation expires/);
    assert.match(readings[2]![1]!, /Conversation expires in ~4s/);
    assert.equal(readings[3]![2], readings[2]![1], "the fresh turn gets a reading even at identical precision");
    const batch = requests[2]!.slice(requests[1]!.length);
    assert.deepEqual(batch.map((message) => message.role), ["assistant", "toolResult", "toolResult", "user"]);
    for (const result of batch.filter((message) => message.role === "toolResult")) {
        assert.deepEqual(result.content, [{type: "text", text: "value"}]);
    }
    await assertSerializedClockPrefixes(requests);
});

async function assertSerializedClockPrefixes(requests: Message[][]): Promise<void> {
    const accountClaim = Buffer.from(JSON.stringify({"https://api.openai.com/auth": {chatgpt_account_id: "offline"}})).toString("base64");
    for (const api of ["anthropic-messages", "openai-codex-responses"] as const) {
        let previous: string[] = [];
        for (const messages of requests) {
            const context = normalizeContext({messages});
            let history: string[] = [];
            const options: StreamOptions = {
                apiKey: api === "anthropic-messages" ? "offline" : `offline.${accountClaim}.offline`,
                transport: "sse",
                fetch: async () => { throw new Error("Unexpected network request"); },
                onPayload(body) {
                    assert.ok(body && typeof body === "object");
                    const items = "input" in body ? body.input : "messages" in body ? body.messages : undefined;
                    assert.ok(Array.isArray(items));
                    // Anthropic moves the cache marker to the newest user block. Its presence
                    // can turn string content into an equivalent one-element text block array.
                    history = items.map((item) => api === "openai-codex-responses" ? JSON.stringify(item)
                        : JSON.stringify(item, (key, value) => {
                            if (key === "cache_control") return undefined;
                            if (key === "content" && typeof value === "string") return [{type: "text", text: value}];
                            return value;
                        }));
                    throw new Error("Captured offline payload");
                },
            };
            const stream = api === "anthropic-messages"
                ? anthropicMessages(getBuiltinModel("anthropic", "claude-fable-5"), context, options)
                : codexResponses(getBuiltinModel("openai-codex", "gpt-6-sol"), context, options);
            assert.equal((await stream.result()).errorMessage, "Captured offline payload");
            assert.ok(history.length > previous.length);
            assert.deepEqual(history.slice(0, previous.length), previous, `${api} rewrote an existing request item`);
            assert.equal(history.filter((item) => item.includes("pi.lot clock at ")).length,
                messages.filter((message) => message.role === "user" && textContent(message.content).startsWith("pi.lot clock at ")).length);
            previous = history;
        }
    }
}

test("child session storage failures do not silently fall back to ephemeral history", async (t) => {
    const fixture = await persistenceFixture(t);
    const blocked = path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY);
    writeFileSync(blocked, "blocked");
    const child = await fixture.create(fixture.request("subagent-storage-failed"));
    await assert.rejects(child.prompt("child task", new AbortController().signal), /ENOTDIR|EEXIST/);
});

test("first-message storage failures reject before any model or tool execution", async (t) => {
    const fixture = await persistenceFixture(t);
    const child = await fixture.create(fixture.request("subagent-flush-failed"));
    rmSync(fixture.sessionDir, {recursive: true});
    writeFileSync(fixture.sessionDir, "not a directory");
    await assert.rejects(child.prompt("use probe", new AbortController().signal), /ENOTDIR/);
    assert.equal(fixture.modelRequests(), 0);
});

test("relative custom session directories produce absolute parent links", async (t) => {
    const fixture = await persistenceFixture(t, {relativeSessionDir: true});
    const parentFile = fixture.parent.getSessionFile();
    assert.ok(parentFile);
    const request = fixture.request("subagent-relative-storage");
    const child = await fixture.create(request);
    await child.prompt("child task", new AbortController().signal);
    child.dispose();
    const info = (await SessionManager.list(fixture.cwd, path.join(fixture.sessionDir, CHILD_SESSION_DIRECTORY)))
        .find((session) => session.id === request.agentIdentifier);
    assert.ok(info);
    assert.equal(info.parentSessionPath, path.resolve(parentFile));
});

test("persistent children require a known immediate parent session", async (t) => {
    const fixture = await persistenceFixture(t);
    await assert.rejects(fixture.create(fixture.request("subagent-orphan", {
        parentAgentIdentifier: "unknown-parent",
    })), /Parent subagent session is unavailable: unknown-parent/);
    assert.ok(!readdirSync(fixture.sessionDir).some((file) => file.includes("subagent-orphan")));
});

async function persistenceFixture(t: TestContext, options: {
    ephemeral?: boolean; relativeSessionDir?: boolean;
    onRequest?: (messages: Message[]) => void;
    replies?: {stopReason: "toolUse" | "length" | "stop"; content: AssistantMessage["content"]}[];
} = {}) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pilot-subagent-persistence-"));
    const cwd = path.join(directory, "project");
    const sessionDir = path.join(directory, "configured-sessions");
    const children: SubagentChildSession[] = [];
    t.after(() => {
        for (const child of children) child.dispose();
        rmSync(directory, {recursive: true, force: true});
    });
    mkdirSync(cwd);
    const parent = options.ephemeral
        ? SessionManager.inMemory(cwd, {id: "parent"})
        : SessionManager.create(cwd, options.relativeSessionDir ? path.relative(process.cwd(), sessionDir) : sessionDir,
            {id: "parent"});
    parent.appendMessage({role: "user", content: "parent task", timestamp: Date.now()});

    const runtime = await ModelRuntime.create({
        credentials: {
            async read() { return undefined; },
            async list() { return []; },
            async modify() { throw new Error("unexpected credential mutation"); },
            async delete() { throw new Error("unexpected credential deletion"); },
        },
        modelsPath: null,
        refreshOnCreate: false,
    });
    let notifyWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { notifyWaiting = resolve; });
    let modelRequests = 0;
    const replies = options.replies;
    const onRequest = options.onRequest;
    runtime.registerProvider(provider, {
        apiKey: "test-only-key",
        baseUrl: "https://offline.invalid",
        api: "openai-responses",
        models: [{
            id: modelId, name: "Offline persistence test", reasoning: true, input: ["text"],
            cost, contextWindow: 1_000_000, maxTokens: 100_000,
        }],
        streamSimple(model, context, options) {
            modelRequests++;
            onRequest?.(context.messages);
            const last = context.messages.at(-1);
            const task = last?.role === "user" ? textContent(last.content) : "";
            const reply = replies?.[modelRequests - 1];
            const stopReason = reply?.stopReason ?? (task === "fail" ? "error" : task === "use probe" ? "toolUse" : "stop");
            const message: AssistantMessage = {
                role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content: reply?.content ?? (task === "use probe" ? [
                    {type: "thinking", thinking: "inspect the delegated evidence", thinkingSignature: "signature"},
                    {type: "toolCall", id: "probe-call", name: "persistence_probe", arguments: {}},
                ] : [{type: "text", text: last?.role === "toolResult" ? answer : `reply:${task}`}]),
                usage: {input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost},
                stopReason, timestamp: Date.now(),
            };
            const stream = createAssistantMessageEventStream();
            stream.push({type: "start", partial: {...message, content: [], stopReason: "pending"}});
            const first = reply?.content[0];
            if (first?.type === "text") {
                stream.push({type: "text_delta", contentIndex: 0, delta: first.text, partial: message});
            }
            if (task === "wait for abort") {
                assert.ok(options?.signal);
                const abort = () => stream.push({
                    type: "error", reason: "aborted",
                    error: {...message, stopReason: "aborted", errorMessage: "request aborted"},
                });
                if (options.signal.aborted) abort();
                else options.signal.addEventListener("abort", abort, {once: true});
                notifyWaiting();
            } else if (stopReason === "error") {
                stream.push({type: "error", reason: "error", error: {...message, errorMessage: "intentional provider failure"}});
            } else {
                stream.push({type: "done", reason: stopReason, message});
            }
            return stream;
        },
    });
    t.mock.method(ModelRuntime, "create", async () => runtime);
    const factory = new SdkSubagentSessionFactory({sessionManager: parent} as unknown as ExtensionContext, undefined,
        ({kind, provider, model, usage, note}) => parent.appendUsage(kind, provider, model, usage, note));
    return {
        directory, cwd, sessionDir, parent, waiting, factory, modelRequests: () => modelRequests,
        usage: () => parent.getEntries().filter((entry) => entry.type === "usage"),
        request(agentIdentifier: string, overrides: Partial<SubagentSessionRequest> = {}): SubagentSessionRequest {
            return {
                parentAgentIdentifier: parent.getSessionId(), agentIdentifier, cwd,
                task: "delegated task", role: "persistence tester", capabilities: [], timeoutSeconds: 30,
                reasoningSkill: SubagentReasoningSkill.MID, reasoningAmount: SubagentReasoningAmount.MID,
                modelPreference: `${provider}/${modelId}`, systemPrompt: "PERSISTED_CHILD_INSTRUCTIONS",
                ...overrides,
            };
        },
        async create(request: SubagentSessionRequest, tools: ToolDefinition[] = []) {
            const child = await factory.create(request, tools, new AbortController().signal);
            children.push(child);
            return child;
        },
    };
}

function textContent(content: Message["content"]): string {
    return typeof content === "string" ? content : content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

function sessionMessages(sessionManager: SessionManager) {
    return sessionManager.getEntries()
        .filter((entry): entry is SessionMessageEntry => entry.type === "message")
        .map((entry) => entry.message);
}
