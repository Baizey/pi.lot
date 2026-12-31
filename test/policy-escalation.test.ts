import assert from "node:assert/strict";
import test from "node:test";
import fs, {realpathSync} from "node:fs";
import type {ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionToolContext} from "@earendil-works/pi-coding-agent";
import {PolicyCommand} from "../src/commands/PolicyCommand.js";
import {PolicySlips} from "../src/policy/PolicySlips.js";
import {
    PolicyApprovalRoute,
    ReviewerVerdict,
    type AgentPolicyApprovalRequest,
    type ReviewerDecision,
} from "../src/policy/AgentPolicyDecisionFlow.js";
import {PolicyApprovalAuditOutcome, type PolicyApprovalAuditRecord} from "../src/policy/PolicyApprovalAuditLog.js";
import {PolicyDecisionFlow, type QueuedPolicyApproval} from "../src/policy/PolicyDecisionFlow.js";
import {PolicyRuntime} from "../src/policy/PolicyRuntime.js";
import {PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResolutionSource, PolicyResponse, type Policy} from "../src/policy/types.js";
import {initialSubagentDefaults} from "../src/subagents/SubagentDefaults.js";
import {SubagentPolicyDecisionFlow} from "../src/subagents/SubagentPolicyDecisionFlow.js";
import {UiDecisionFlowManager} from "../src/tui/UiDecisionFlowManager.js";
import {scriptedPolicyApproval} from "./fixtures/QueuedPolicyApproval.js";

const target = "/workspace/project/issue.txt";
const access = PolicyAccessType.FS_READ;
const question = "Is reading project issues part of the task?";
const slip = {name: "issues", text: "Read issue fixtures for this repository only."};

function escalate(request: AgentPolicyApprovalRequest): ReviewerDecision {
    return {
        uri: request.uri, accessType: request.accessType, reason: question,
        lifetime: PolicyLifetime.ONCE, status: ReviewerVerdict.ASK_USER,
    };
}

function fixture(flow: QueuedPolicyApproval, review: (request: AgentPolicyApprovalRequest) => ReviewerDecision = escalate) {
    const records: PolicyApprovalAuditRecord[] = [];
    const requests: AgentPolicyApprovalRequest[] = [];
    const stored: Policy[] = [];
    const database = {
        initializeSchema() {}, loadPolicies: () => [], deletePolicy() {}, upsertPolicies: (policies: Policy[]) => stored.push(...policies),
    };
    const runtime = new PolicyRuntime("root", database, flow, undefined, undefined, {append: record => records.push(record)});
    runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.ask_llm);
    runtime.setAgentDecisionFlow({async askForPolicy(request) {
        requests.push(request);
        return review(request);
    }});
    const run = (agent = "root") => runtime.beginToolCall(agent)(target, access);
    return {runtime, run, records, requests, stored, database};
}

function dialogs(...answers: (string | undefined)[]) {
    const prompts: string[] = [];
    const answer = async (title: string) => {
        prompts.push(title);
        return answers.shift();
    };
    const ctx = {mode: "rpc", hasUI: true, ui: {select: answer, input: answer}} as unknown as ExtensionContext;
    const slips = new PolicySlips();
    slips.list = () => [slip];
    const flow = new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx), slips});
    return {flow, prompts};
}

test("explicit escalation uses a previewed slip once; only requester and descendants see the explanation", async () => {
    const {flow, prompts} = dialogs(target, "Allow", "Once + guide this branch", "/issues", "Use this slip");
    const {runtime, run, requests, records, stored} = fixture(flow);
    runtime.registerPolicyPrincipal("lead", "root", []);
    runtime.registerPolicyPrincipal("peer", "root", []);
    runtime.registerPolicyPrincipal("worker", "lead", []);
    const first = await run("lead");
    assert.equal(first.resolutionSource, PolicyResolutionSource.NEW_USER_DECISION);
    assert.equal(first.matchedLifetime, PolicyLifetime.ONCE);
    assert.equal(first.matchedStatus, PolicyResponse.ALLOWED);
    assert.ok(prompts.every(title => title.includes(question)));
    assert.ok(prompts.at(-1)?.includes(slip.text));
    assert.equal(records.length, 1);
    assert.equal(records[0].route, PolicyApprovalRoute.USER);
    assert.equal(records[0].requestId, requests[0].requestId);
    assert.deepEqual(records[0].escalation, {question, guided: true, slip: "issues"});
    assert.deepEqual(stored, []);
    const [entry] = runtime.activeGuidance();
    assert.deepEqual(entry, {agentIdentifier: "lead", target, scope: target, accessType: access,
        status: PolicyResponse.ALLOWED, reason: slip.text, slip: "issues"});
    const seen: string[] = [];
    runtime.setAgentDecisionFlow({async askForPolicy(request) {
        if (request.reviewSource === PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM && request.guidance?.length) {
            seen.push(request.requestingAgentIdentifier);
            assert.deepEqual(request.guidance, [entry]);
            assert.deepEqual(request.allowedLifetimes, [PolicyLifetime.ONCE]);
        }
        return {...escalate(request), status: ReviewerVerdict.DENIED};
    }});
    for (const agent of ["worker", "lead", "peer", "root"]) assert.equal((await run(agent)).matchedStatus, PolicyResponse.DENIED);
    runtime.revokeGuidance(entry);
    await run("worker");
    assert.deepEqual(seen, ["worker", "lead"]);
    assert.deepEqual(runtime.activeGuidance(), []);
});

test("declining a slip and writing a denial requires a nonempty answer and never installs a session deny", async () => {
    const {flow, prompts} = dialogs(target, "Deny", "Once + guide this branch", "/issues", "Choose another reason",
        "Write a reason", "  ", "Private workspace", target, "Allow", "Once", "One exception");
    const {runtime, run} = fixture(flow);
    assert.equal((await run()).matchedReason, "Private workspace");
    assert.ok(prompts.some(title => title.startsWith("Enter 1–")));
    assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
    assert.equal(runtime.activeGuidance().length, 1);
    assert.equal(runtime.activeGuidance()[0].status, PolicyResponse.DENIED);
    assert.equal(runtime.activeGuidance()[0].slip, undefined);
    runtime.beginShutdown();
    assert.deepEqual(runtime.activeGuidance(), []);
    assert.deepEqual(fixture(flow).runtime.activeGuidance(), []);
});

test("cancellation, fake shortcuts, blank and late answers never authorize or teach", async () => {
    for (const answers of [[], ["ALLOW_ALL_ONCE"], [target, "Allow", "This session", ""],
        [target, "Allow", "Always on this computer"], [target, "Allow", "Once + guide this branch", "/issues"]]) {
        const {runtime, run, stored, records} = fixture(dialogs(...answers).flow);
        const result = await run();
        assert.equal(result.matchedStatus, PolicyResponse.DENIED);
        assert.equal(result.resolutionSource, PolicyResolutionSource.SYSTEM);
        assert.deepEqual(stored, []);
        assert.deepEqual(runtime.activeGuidance(), []);
        assert.equal(records[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
    }
});

test("a reviewer cannot choose human authority, grant a session from guidance, or escalate an ancestor review", async () => {
    for (const invalid of [{uri: "/workspace"}, {accessType: PolicyAccessType.FS_WRITE}, {lifetime: PolicyLifetime.SESSION},
        {reason: " "}, {reason: "a".repeat(2001)}]) {
        const {flow, prompts} = dialogs();
        const {run} = fixture(flow, request => ({...escalate(request), ...invalid}));
        assert.equal((await run()).resolutionSource, PolicyResolutionSource.SYSTEM);
        assert.deepEqual(prompts, []);
    }
    const {flow, prompts} = dialogs(target, "Allow", "Once + guide this branch", "Write a reason", "Read for this job");
    const {run, runtime} = fixture(flow);
    await run();
    runtime.setAgentDecisionFlow({async askForPolicy(request) {
        return {...escalate(request), lifetime: PolicyLifetime.SESSION, status: ReviewerVerdict.ALLOWED};
    }});
    assert.equal((await run()).resolutionSource, PolicyResolutionSource.SYSTEM);
    runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
    runtime.registerPolicyPrincipal("child", "root", []);
    runtime.setAgentDecisionFlow({async askForPolicy(request) { return escalate(request); }});
    assert.equal((await run("child")).matchedStatus, PolicyResponse.DENIED);
    assert.equal(prompts.length, 5);
});

test("a changed fallback, task, abort or invalid choice at completion fails closed without guidance", async () => {
    for (const change of ["fallback", "context", "abort", "duration", "scope"]) {
        const abort = new AbortController();
        const {runtime, stored} = fixture(scriptedPolicyApproval((uri, accessType) => {
            if (change === "fallback") runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.ask_user);
            if (change === "context") runtime.updatePolicyPrincipalContext("root", {task: "different"});
            if (change === "abort") abort.abort();
            return {uri: change === "scope" ? "/other" : uri, accessType, status: PolicyResponse.ALLOWED,
                lifetime: change === "duration" ? PolicyLifetime.LOCAL : PolicyLifetime.ONCE, reason: "Issue fixtures", guide: {}};
        }));
        const result = await runtime.beginToolCall("root")(target, access, abort.signal);
        assert.equal(result.resolutionSource, PolicyResolutionSource.SYSTEM);
        assert.deepEqual(runtime.activeGuidance(), []);
        assert.deepEqual(stored, []);
    }
});

test("the structured tool escalates a network root even when the scope enum lacks its trailing slash", async () => {
    const {flow, prompts} = dialogs("example.org", "Deny", "Once + guide this branch", "Write a reason", "No external fetches");
    const {runtime, records} = fixture(flow);
    runtime.setDefaultResponse(PolicyArea.web_read, PolicyFallbackResponse.ask_llm);
    const reviewer = new SubagentPolicyDecisionFlow({
        async create(_request, tools) {
            return {
                async prompt(_task, signal) {
                    await tools[0].execute("ask", {scope: "example.org", lifetime: PolicyLifetime.ONCE,
                        status: ReviewerVerdict.ASK_USER, reason: question}, signal, undefined, {} as ExtensionToolContext);
                    return "submitted";
                },
                async steer() { return false; }, async abort() {}, dispose() {},
            };
        },
    }, () => initialSubagentDefaults);
    runtime.setAgentDecisionFlow(reviewer);
    const result = await runtime.beginToolCall("root")("https://example.org/", PolicyAccessType.HTTP_GET);
    await reviewer.close();
    assert.ok(prompts[0].includes("example.org/"));
    assert.equal(result.resolutionSource, PolicyResolutionSource.NEW_USER_DECISION);
    assert.equal(result.matchedStatus, PolicyResponse.DENIED);
    assert.equal(records[0].operation.target, "example.org/");
    assert.equal(runtime.activeGuidance()[0].reason, "No external fetches");
});

test("cancelling an active escalation cannot turn into a concurrent session allow", async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const opened = new Promise<void>(resolve => { started = resolve; });
    const ctx = {mode: "rpc", hasUI: true, ui: {select: async () => {
        started();
        await pending;
        return undefined;
    }}} as unknown as ExtensionContext;
    const {runtime, run} = fixture(new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx)}));
    const first = run();
    await opened;
    runtime.setAgentDecisionFlow({async askForPolicy(request) {
        return {...escalate(request), status: ReviewerVerdict.ALLOWED, lifetime: PolicyLifetime.SESSION};
    }});
    assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
    release();
    assert.equal((await first).matchedStatus, PolicyResponse.DENIED);
    assert.deepEqual(runtime.activeGuidance(), []);
});

test("a slip edited during confirmation cannot authorize or silently substitute another reason", async () => {
    let current = slip;
    const answers = [target, "Allow", "Once + guide this branch", "/issues", "Use this slip"];
    const ctx = {mode: "rpc", hasUI: true, ui: {select: async () => {
        if (answers.length === 1) current = {...slip, text: "A different rationale"};
        return answers.shift();
    }}} as unknown as ExtensionContext;
    const slips = new PolicySlips();
    slips.list = () => [current];
    const {runtime, run, records} = fixture(new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx), slips}));
    const result = await run();
    assert.equal(result.matchedStatus, PolicyResponse.DENIED);
    assert.match(result.matchedReason, /slip changed/);
    assert.equal(records.length, 1);
    assert.equal(records[0].route, PolicyApprovalRoute.USER);
    assert.equal(records[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
    assert.deepEqual(records[0].escalation, {question, guided: false, slip: slip.name});
    assert.deepEqual(runtime.activeGuidance(), []);
});

test("the guidance budget preserves complete entries and leaves ordinary approvals available", async () => {
    const reason = "界".repeat(2000);
    let full = false;
    const {run, runtime} = fixture(scriptedPolicyApproval((uri, accessType, _signal, ctx) => {
        full = !ctx?.escalation?.canGuide;
        return {uri, accessType, status: PolicyResponse.ALLOWED, lifetime: PolicyLifetime.ONCE,
            reason, ...(!full && {guide: {}})};
    }));
    for (let i = 0; i < 24 && !full; i++) assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
    assert.ok(full);
    const entries = runtime.activeGuidance();
    assert.ok(entries.length > 0 && entries.every(e => e.reason === reason));
    assert.ok(Buffer.byteLength(JSON.stringify(entries, null, 2)) <= 32_000);
});

test("/policy shows the actual guidance snapshot and revokes only after confirmation", async () => {
    const {runtime, run} = fixture(dialogs(target, "Allow", "Once + guide this branch", "/issues", "Use this slip").flow);
    await run();
    let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
    const pi = {registerCommand(_name: string, value: typeof command) { command = value; }} as ExtensionAPI;
    new PolicyCommand(pi, new PolicySlips(), () => runtime).register();
    for (const confirm of [false, true]) {
        let preview = "";
        await command.handler("", {mode: "rpc", hasUI: true, ui: {
            select: async (_title: string, choices: string[]) => choices[0],
            confirm: async (_title: string, detail: string) => { preview = detail; return confirm; },
            notify() {},
        }} as unknown as ExtensionCommandContext);
        assert.ok(preview.includes(target) && preview.includes(slip.text));
        assert.equal(runtime.activeGuidance().length, confirm ? 0 : 1);
    }
});

test("removing guidance invalidates in-flight model decisions", async () => {
    const {runtime, run} = fixture(dialogs(target, "Allow", "Once + guide this branch", "/issues", "Use this slip").flow);
    runtime.registerPolicyPrincipal("worker", "root", []);
    await run("worker");
    runtime.setAgentDecisionFlow({async askForPolicy(request) {
        runtime.revokeGuidance(runtime.activeGuidance()[0]);
        return {...escalate(request), status: ReviewerVerdict.ALLOWED};
    }});
    assert.equal((await run("worker")).resolutionSource, PolicyResolutionSource.SYSTEM);
    assert.deepEqual(runtime.activeGuidance(), []);
});

test("recycling a principal ID never restores a released agent's guidance", async () => {
    const {runtime, run} = fixture(dialogs(target, "Allow", "Once + guide this branch", "/issues", "Use this slip").flow);
    runtime.registerPolicyPrincipal("worker", "root", []);
    await run("worker");
    assert.equal(runtime.activeGuidance().length, 1);
    runtime.removePolicyPrincipal("worker");
    runtime.registerPolicyPrincipal("worker", "root", []);
    assert.deepEqual(runtime.activeGuidance(), []);
});

for (const attempt of ["bad scope", "invalid schema", "duplicate", "truncated", "coerced"]) {
    test(`review cannot recover from a rejected submission or duplicate (${attempt})`, async t => {
        const {flow, prompts} = dialogs();
        const {runtime, run, stored} = fixture(flow);
        const reviewer = new SubagentPolicyDecisionFlow({
            async create(_request, [tool]) {
                return {
                    async prompt(_task, signal, onUpdate) {
                        const allow = {scope: target, lifetime: PolicyLifetime.SESSION,
                            status: ReviewerVerdict.ALLOWED, reason: "Read issues"};
                        const first = attempt === "bad scope" ? {...allow, scope: "/workspace",
                            lifetime: PolicyLifetime.ONCE, status: ReviewerVerdict.ASK_USER} : allow;
                        const submit = async (id: string, input: unknown) => {
                            // Like Pi, a tool error is returned to the model rather than ending the prompt.
                            try {
                                await tool.execute(id, input, signal, undefined, {} as ExtensionToolContext);
                            } catch {}
                        };
                        if (attempt === "truncated") {
                            onUpdate?.({latestLine: "Failed policy_decision", toolFailed: true});
                        } else if (attempt === "coerced") {
                            tool.prepareArguments?.({...allow, reason: false});
                            await submit("coerced", {...allow, reason: "false"});
                            return "submitted";
                        } else if (attempt === "invalid schema") {
                            tool.prepareArguments?.({...allow, status: "INVALID"});
                            tool.prepareArguments?.(allow);
                        } else {
                            await submit("first", first);
                        }
                        await submit("second", allow);
                        return "submitted";
                    },
                    async steer() { return false; }, async abort() {}, dispose() {},
                };
            },
        }, () => initialSubagentDefaults);
        t.after(() => reviewer.close());
        runtime.setAgentDecisionFlow(reviewer);
        assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
        assert.deepEqual(prompts, []);
        assert.deepEqual(stored, []);
    });
}

for (const phase of ["review", "prompt"]) for (const alias of [false, true]) {
    test(`an escalation cannot follow a replaced ${alias ? "alias" : "target"} during ${phase}`, async t => {
        let moved = false;
        let prompted = false;
        // Model a symlink replacement without relying on sandbox symlink privileges.
        const original = realpathSync.native;
        t.mock.method(realpathSync, "native", (input: string) => {
            if (input === process.cwd()) {
                if (moved) return "/other/project";
                if (alias) return original(process.cwd() + "/src");
            }
            return original(input);
        });
        const {runtime, stored} = fixture(scriptedPolicyApproval((_uri, accessType) => {
            prompted = true;
            moved = true;
            return {uri: "/", accessType, status: PolicyResponse.ALLOWED,
                lifetime: PolicyLifetime.LOCAL, reason: "Read project"};
        }), request => {
            moved = phase === "review";
            return escalate(request);
        });
        const result = await runtime.beginToolCall("root")(process.cwd(), access);
        assert.equal(result.matchedStatus, PolicyResponse.DENIED);
        assert.equal(prompted, phase === "prompt");
        assert.deepEqual(stored, []);
    });
}

for (const phase of ["review", "prompt"]) {
    test(`pending write rejects a dangling link created during ${phase}`, async t => {
        const path = process.cwd() + "/missing-output";
        let linked = false;
        const lstat = fs.lstatSync;
        const realpath = realpathSync.native;
        // A dangling link has a directory entry, but following it still reports ENOENT.
        t.mock.method(fs, "lstatSync", (input: string, options: fs.StatSyncOptions) =>
            input === path && linked ? {isSymbolicLink: (): boolean => true} : lstat(input, options));
        t.mock.method(realpathSync, "native", (input: string) => {
            if (input === path && linked) throw Object.assign(new Error("dangling"), {code: "ENOENT"});
            return realpath(input);
        });
        const {runtime, stored} = fixture(scriptedPolicyApproval((uri, accessType) => {
            linked = true;
            return {uri, accessType, status: PolicyResponse.ALLOWED,
                lifetime: PolicyLifetime.LOCAL, reason: "Create output"};
        }), request => {
            linked = phase === "review";
            return escalate(request);
        });
        runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.ask_llm);
        const result = await runtime.once("root", path, PolicyAccessType.FS_WRITE);
        assert.equal(result.matchedStatus, PolicyResponse.DENIED);
        assert.deepEqual(stored, []);
    });
}

for (const stage of ["select", "input"]) {
    test(`an escalation preserves the reviewer's request when ${stage} rejects`, async () => {
        const answers = [target, "Allow", "Once"];
        let failed = false;
        const reject = async () => { failed = true; throw new Error("Dialog unavailable"); };
        const ctx = {mode: "rpc", hasUI: true, ui: {
            select: stage === "select" ? reject : async () => answers.shift(), input: reject,
        }} as unknown as ExtensionContext;
        const {run, records, requests} = fixture(new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx)}));
        assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
        assert.ok(failed);
        assert.equal(records.length, 1);
        assert.equal(records[0].requestId, requests[0].requestId);
        assert.equal(records[0].decision.status, ReviewerVerdict.ASK_USER);
        assert.equal(records[0].decision.reason, question);
        assert.equal(records[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
    });
}

test("a headless escalation never records a human decision", async () => {
    const ctx = {mode: "print", hasUI: false} as ExtensionContext;
    const {run, records} = fixture(new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx)}));
    assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
    assert.equal(records.length, 1);
    assert.equal(records[0].route, PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM);
    assert.equal(records[0].decision.status, ReviewerVerdict.ASK_USER);
    assert.equal(records[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
});

test("cancelling an escalation before prompting audits only the original reviewer request", async () => {
    let start!: () => void;
    let release!: () => void;
    const opened = new Promise<void>(resolve => { start = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ctx = {mode: "rpc", hasUI: true, ui: {select: async () => {
        start();
        await pending;
        return undefined;
    }}} as unknown as ExtensionContext;
    const {runtime, run, records, requests} = fixture(new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx)}));
    const first = run();
    await opened;
    const controller = new AbortController();
    const second = runtime.beginToolCall("root")(target, access, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    assert.equal((await second).matchedStatus, PolicyResponse.DENIED);
    release();
    await first;
    const cancelled = records.filter(record => record.requestId === requests[1].requestId);
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0].route, PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM);
    assert.equal(cancelled[0].decision.status, ReviewerVerdict.ASK_USER);
    assert.equal(cancelled[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
});

test("an explicit human denial cannot be replaced by a concurrent model allow", async () => {
    const {runtime, run, records} = fixture(scriptedPolicyApproval(async (uri, accessType) => {
        runtime.setAgentDecisionFlow({async askForPolicy(request) {
            return {...escalate(request), status: ReviewerVerdict.ALLOWED, lifetime: PolicyLifetime.SESSION};
        }});
        assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
        return {uri, accessType, status: PolicyResponse.DENIED, lifetime: PolicyLifetime.ONCE, reason: "No", guide: {}};
    }));
    assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
    assert.equal(records[0].result.status, PolicyResponse.ALLOWED);
    assert.equal(records.at(-1)?.route, PolicyApprovalRoute.USER);
    assert.equal(records.at(-1)?.result.status, PolicyResponse.DENIED);
    assert.deepEqual(runtime.activeGuidance(), []);
});

for (const phase of ["queued", "prompting"]) {
    test(`revoking guidance invalidates a ${phase} escalation`, async () => {
        let count = 0;
        const {runtime, run, stored, records} = fixture({async resolveQueuedPolicy(uri, accessType, resolution) {
            const first = ++count === 1;
            const revoke = () => runtime.revokeGuidance(runtime.activeGuidance()[0]);
            if (!first && phase === "queued") revoke();
            const current = resolution.beforePrompt();
            if (current) return current;
            if (!first && phase === "prompting") revoke();
            return resolution.complete({uri, accessType, status: PolicyResponse.ALLOWED,
                lifetime: first ? PolicyLifetime.ONCE : PolicyLifetime.LOCAL, reason: "Read issues",
                ...(first && {guide: {}})});
        }});
        assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
        assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
        assert.deepEqual(stored, []);
        assert.equal(records.length, 2);
        assert.equal(records[1].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
        assert.equal(records[1].route, phase === "queued"
            ? PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM : PolicyApprovalRoute.USER);
        if (phase === "queued") assert.equal(records[1].decision.status, ReviewerVerdict.ASK_USER);
    });
}

test("a failed durable human decision is audited as USER, not as a reviewer denial", async () => {
    const {runtime, run, database, records} = fixture(dialogs(target, "Allow", "Always on this computer", "Read issues").flow);
    database.upsertPolicies = () => { throw new Error("busy"); };
    assert.equal((await run()).matchedStatus, PolicyResponse.DENIED);
    assert.equal(records.length, 1);
    assert.equal(records[0].route, PolicyApprovalRoute.USER);
    assert.equal(records[0].outcome, PolicyApprovalAuditOutcome.FAILED_CLOSED);
    assert.equal(records[0].decision.status, PolicyResponse.ALLOWED);
    assert.equal(records[0].escalation?.question, question);
    assert.deepEqual(runtime.activeGuidance(), []);
});

test("queued escalations offer guidance according to capacity when the prompt opens", async () => {
    let lastSlot = false;
    const {runtime, run} = fixture({async resolveQueuedPolicy(uri, accessType, resolution, _signal, context) {
        if (lastSlot) {
            lastSlot = false;
            await run(); // A previous prompt consumes the final slot before this one opens.
        }
        assert.equal(resolution.beforePrompt(), undefined);
        const guide = context?.escalation?.canGuide;
        return resolution.complete({uri, accessType, status: PolicyResponse.ALLOWED,
            lifetime: PolicyLifetime.ONCE, reason: "Read issues", ...(guide && {guide: {}})});
    }});
    for (let i = 0; i < 23; i++) await run();
    lastSlot = true;
    assert.equal((await run()).matchedStatus, PolicyResponse.ALLOWED);
    assert.equal(runtime.activeGuidance().length, 24);
});

test("synchronized escalations reprompt for reasons exceeding the global policy byte limit", async () => {
    const limit = "界".repeat(1365) + "a";
    const {flow, prompts} = dialogs("example.org", "Allow", "Always synchronized", limit + "b", limit);
    const {runtime, stored} = fixture(flow);
    runtime.setDefaultResponse(PolicyArea.web_read, PolicyFallbackResponse.ask_llm);
    const result = await runtime.beginToolCall("root")("https://example.org/", PolicyAccessType.HTTP_GET);
    assert.equal(result.matchedLifetime, PolicyLifetime.GLOBAL);
    assert.equal(prompts.length, 5);
    assert.equal(stored[0].info[PolicyAccessType.HTTP_GET]?.reason, limit);
});
