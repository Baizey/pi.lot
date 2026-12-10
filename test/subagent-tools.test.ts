import assert from "node:assert/strict";
import test from "node:test";
import {validateToolArguments, type JsonObject} from "@earendil-works/pi-ai";
import type {ExtensionContext, ExtensionToolContext, Theme, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {SubagentCoordinator} from "../src/subagents/SubagentCoordinator.js";
import {SubagentToolCatalog} from "../src/subagents/SubagentToolCatalog.js";
import {subagentToolResult} from "../src/subagents/SubagentToolResult.js";
import type {PolicyPrincipalRegistry} from "../src/policy/PolicyRuntime.js";
import {ApprovalWaitScope} from "../src/runtime/ApprovalWaitScope.js";
import {
    SubagentReasoningAmount,
    SubagentReasoningSkill,
} from "../src/subagents/SubagentReasoning.js";
import {
    initialSubagentDefaults,
} from "../src/subagents/SubagentDefaults.js";
import {AGENT_CAPABILITIES} from "../src/subagents/AgentCapability.js";
import {SubagentJobStatus, type SubagentChildSessionFactory, type SubagentJobSnapshot} from "../src/subagents/types.js";
import {SubagentMessageTool} from "../src/tools/subagent/SubagentMessageTool";
import {SubagentSpawnTool} from "../src/tools/subagent/SubagentSpawnTool";
import {SubagentStatusTool} from "../src/tools/subagent/SubagentStatusTool";
import {SubagentStopTool} from "../src/tools/subagent/SubagentStopTool";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {createNativeExtensionApi} from "./fixtures/NativeExtensionApi.js";

const expectedNames = ["subagent_spawn", "subagent_status", "subagent_message", "subagent_stop"];

test("each subagent tool registers independently and delegates only to the coordinator", async (t) => {
    const registered: ToolDefinition<any, any>[] = [];
    const pi = await createNativeExtensionApi();
    t.mock.method(pi, "registerTool", (tool: ToolDefinition<any, any>) => { registered.push(tool); });
    let coordinator: SubagentCoordinator | undefined;
    const coordinatorProvider = () => {
        if (!coordinator) throw new Error("Subagent session is not available");
        return coordinator;
    };
    const displayRows = new ToolDisplayRows();
    const tools = [
        new SubagentSpawnTool(pi, coordinatorProvider, () => ({
            ...initialSubagentDefaults,
            mid: "provider/default-mid",
        }), displayRows),
        new SubagentStatusTool(pi, coordinatorProvider, displayRows),
        new SubagentMessageTool(pi, coordinatorProvider, displayRows),
        new SubagentStopTool(pi, coordinatorProvider, displayRows),
    ];
    for (const tool of tools) tool.register();

    assert.deepEqual(registered.map((tool) => tool.name), expectedNames);
    assert.deepEqual(tools.map((tool) => tool.toolDefinition().name), expectedNames);
    assert.equal(registered.every((tool) => tool.renderCall && tool.renderResult), true);
    assert.equal(registered.every((tool) => tool.renderShell === "self"), true);
    const spawnProperties = (registered[0]!.parameters as any).properties;
    assert.equal("toolkits" in spawnProperties, false);
    assert.equal("model" in spawnProperties, false);
    assert.equal("mode" in spawnProperties, false);
    assert.equal(spawnProperties.timeoutSeconds.minimum, 1);
    assert.equal(spawnProperties.timeoutSeconds.maximum, 86_400);
    assert.equal(spawnProperties.timeoutSeconds.default, 86_400);
    const statusProperties = (registered[1]!.parameters as any).properties;
    assert.deepEqual(statusProperties.mode.enum, ["all", "first"]);
    assert.equal(statusProperties.mode.default, "all");
    assert.equal(statusProperties.waitSeconds.maximum, 3_600);
    assert.deepEqual(spawnProperties.capabilities.items.enum, AGENT_CAPABILITIES);
    assert.deepEqual(spawnProperties.reasoning_skill.enum, Object.values(SubagentReasoningSkill));
    assert.deepEqual(spawnProperties.reasoning_amount.enum, Object.values(SubagentReasoningAmount));
    assert.deepEqual(
        (registered[0]!.parameters as any).required,
        ["task", "role", "reasoning_skill", "reasoning_amount"],
    );

    const theme = plainTheme();
    const reasoning = {
        reasoning_skill: SubagentReasoningSkill.MID,
        reasoning_amount: SubagentReasoningAmount.MID,
    };
    const minimalCalls = [
        [{task: "Delegate work", role: "reviewer", ...reasoning}, "  subagent_spawn | reviewer"],
        [{jobIds: ["job-1", "job-2"], waitSeconds: 2}, "  subagent_status | job-1, job-2 (wait 2s)"],
        [{jobId: "job-1", task: "Continue"}, "  subagent_message | job-1"],
        [{jobId: "job-1"}, "  subagent_stop | job-1"],
    ] as const;
    for (let index = 0; index < registered.length; index++) {
        const tool = registered[index]!;
        const [args, expected] = minimalCalls[index]!;
        assert.deepEqual(
            tool.renderCall!(args, theme, renderContext(args)).render(120),
            [expected],
        );
    }

    const spawnArgs = {
        task: numberedLines(10),
        role: "reviewer",
        ...reasoning,
    };
    const truncatedCall = registered[0]!.renderCall!(
        spawnArgs,
        theme,
        renderContext(spawnArgs, {}, true),
    ).render(120);
    assert.equal(truncatedCall.at(-1), "... (2 more lines)");
    const fullCall = registered[0]!.renderCall!(
        spawnArgs,
        theme,
        renderContext(spawnArgs, {pilotFullDisplay: true}),
    ).render(120);
    assert.equal(fullCall.at(-1), "line 10");

    const output = {content: [{type: "text" as const, text: numberedLines(10)}], details: {jobs: []}};
    assert.deepEqual(
        registered[0]!.renderResult!(
            output,
            {expanded: true, isPartial: false},
            theme,
            renderContext(spawnArgs, {}, true),
        ).render(120),
        ["", "... (2 earlier lines)", ...numberedLineArray(8, 3)],
    );

    await assert.rejects(
        invoke(registered[0]!, {task: "before", role: "reviewer", ...reasoning}),
        /session is not available/,
    );

    const activePrincipals = new Set<string>();
    const approvalWaitScopes = new Map<string, ApprovalWaitScope>();
    const turnScopes: ApprovalWaitScope[] = [];
    const factory: SubagentChildSessionFactory = {
        async create(request) {
            assert.equal(request.parentAgentIdentifier, "subagent-tool-test-agent");
            assert.equal(request.timeoutSeconds, request.task === "short budget" ? 7 : 86_400);
            assert.equal(request.reasoningSkill, SubagentReasoningSkill.MID);
            assert.equal(request.reasoningAmount, SubagentReasoningAmount.MID);
            assert.equal(request.modelPreference, "provider/default-mid");
            return {
                async prompt(task) {
                    const scope = ApprovalWaitScope.current();
                    assert.ok(scope);
                    assert.equal(approvalWaitScopes.get(request.agentIdentifier), scope);
                    assert.equal(activePrincipals.has(request.agentIdentifier), true);
                    for (const previous of turnScopes) {
                        assert.notEqual(scope, previous);
                        assert.throws(() => previous.setTimeout(() => {}, 10), /closed/);
                    }
                    turnScopes.push(scope);
                    return `completed: ${task}`;
                },
                async steer() {
                    return true;
                },
                async abort() {
                },
                dispose() {
                },
            };
        },
    };
    const policyPrincipals: PolicyPrincipalRegistry = {
        registerPolicyPrincipal(id) {
            activePrincipals.add(id);
        },
        setPolicyApprovalWaitScope(id, scope) {
            if (scope) approvalWaitScopes.set(id, scope);
            else approvalWaitScopes.delete(id);
        },
        removePolicyPrincipal(id) {
            activePrincipals.delete(id);
            approvalWaitScopes.delete(id);
        },
    };
    coordinator = new SubagentCoordinator(
        factory,
        new SubagentToolCatalog({builtins: () => [], mcp: () => [], delegate: () => []}),
        policyPrincipals,
    );
    const result = await invoke(registered[0]!, {task: "work", role: "reviewer", ...reasoning});
    const jobId = (result as any).details.jobs[0].id as string;
    const [settled] = await coordinator.status([jobId], 2);
    assert.equal(settled?.output, "completed: work");
    assert.equal(settled?.status, "idle");
    assert.equal(approvalWaitScopes.size, 0);

    const allStatus = textResult(await invoke(registered[1]!, {}));
    assert.match(allStatus, /Subagent tree:\n○ reviewer \(subagent-/);
    assert.match(allStatus, / — idle: work/);
    const selectedStatus = textResult(await invoke(registered[1]!, {jobIds: [jobId]}));
    assert.doesNotMatch(selectedStatus, /Subagent tree:/);

    await invoke(registered[2]!, {jobId, task: "follow-up work"});
    const [followup] = await coordinator.status([jobId], 2);
    assert.equal(followup?.output, "completed: follow-up work");
    assert.equal(followup?.turns, 2);
    assert.equal(turnScopes.length, 2);
    assert.equal(approvalWaitScopes.size, 0);
    assert.equal(activePrincipals.size, 1);
    for (const scope of turnScopes) {
        assert.throws(() => scope.setTimeout(() => {}, 10), /closed/);
    }

    const short = await invoke(registered[0]!, {
        task: "short budget", role: "reviewer", timeoutSeconds: 7, ...reasoning,
    });
    await coordinator.status([(short as any).details.jobs[0].id], 2);
    await assert.rejects(invoke(registered[0]!, {
        task: "too long", role: "reviewer", timeoutSeconds: 86_401, ...reasoning,
    }), /timeoutSeconds must be between 1 and 86400/);

    await coordinator.close();
    assert.equal(activePrincipals.size, 0);
    assert.equal(approvalWaitScopes.size, 0);
});

test("status mode validates its schema, defaults to all, and forwards first without narrowing the result", async (t) => {
    const pi = await createNativeExtensionApi();
    const coordinator = new SubagentCoordinator({
        async create() { throw new Error("No session should be created"); },
    }, new SubagentToolCatalog({builtins: () => [], mcp: () => [], delegate: () => []}), {
        registerPolicyPrincipal() {},
        removePolicyPrincipal() {},
        setPolicyApprovalWaitScope() {},
    });
    t.after(() => coordinator.close());
    const definition = new SubagentStatusTool(pi, () => coordinator, new ToolDisplayRows()).toolDefinition();
    const validate = (args: JsonObject) => validateToolArguments(definition, {
        type: "toolCall", id: "status-mode", name: definition.name, arguments: args,
    });
    // Native validation accepts omission without applying schema defaults; execution owns the fallback.
    assert.equal((validate({}) as {mode?: string}).mode, undefined);
    for (const mode of ["all", "first"]) assert.equal((validate({mode}) as {mode?: string}).mode, mode);
    assert.equal((validate({mode: null}) as {mode?: string}).mode, undefined);
    for (const mode of ["any", "", 42, false]) assert.throws(() => validate({mode}), /mode/);
    const calls: Parameters<SubagentCoordinator["status"]>[] = [];
    const jobs: SubagentJobSnapshot[] = [];
    t.mock.method(coordinator, "status", async (...args: Parameters<SubagentCoordinator["status"]>) => {
        calls.push(args);
        args[3]?.(jobs);
        return jobs;
    });
    for (const input of [{}, {mode: "all"}, {jobIds: ["one", "two"], waitSeconds: 5, mode: "first"}]) {
        const result = await invoke(definition, input);
        assert.deepEqual((result as {details: {jobs: SubagentJobSnapshot[]}}).details.jobs, jobs);
    }
    assert.deepEqual(calls.map((args) => [args[0], args[1], args[4]]), [
        [undefined, 0, "all"],
        [undefined, 0, "all"],
        [["one", "two"], 5, "first"],
    ]);
    const args = {jobIds: ["one", "two"], waitSeconds: 5, mode: "first"};
    assert.deepEqual(definition.renderCall!(args, plainTheme(), renderContext(args)).render(120), [
        "  subagent_status | one, two (first) (wait 5s)",
    ]);

    // Both answers fit in the coordinator individually. A multi-job tool call must never cut one in half.
    jobs.push(statusJob("one"), statusJob("two"));
    const first = textResult(await invoke(definition, args));
    assert.ok(first.includes(jobs[0]!.output!));
    assert.match(first, /Jobs remaining: 1.*afterJobId="one"/);
    assert.ok(first.length <= 100_000);
    const second = textResult(await invoke(definition, validate({...args, afterJobId: "one"})));
    assert.ok(second.includes(jobs[1]!.output!));
    assert.match(second, /Error: provider failed/);
    assert.doesNotMatch(second, /afterJobId/);
    assert.deepEqual(calls.at(-1)?.[0], args.jobIds, "paging must preserve the wait selection");
    await assert.rejects(invoke(definition, {...args, afterJobId: "absent"}), /restart the listing/);
});

test("a single long task cannot displace its retained answer and error", () => {
    const job = {...statusJob("verbose"), task: "x".repeat(100_000)};
    const result = subagentToolResult([job]);
    const text = textResult(result);
    assert.ok(text.length <= 100_000);
    assert.match(text, /Task: .*\[truncated\]/);
    assert.ok(text.includes(job.output!));
    assert.match(text, /Error: provider failed/);
    assert.deepEqual(result.details, {jobs: [job]});
});

test("large descendant trees can be read across bounded pages using actual job IDs", () => {
    const jobs = Array.from({length: 500}, (_, i) => ({...statusJob(String(i)), createdAt: i}));
    const first = subagentToolResult(jobs, {tree: true});
    const cursor = first.details.nextAfterJobId;
    assert.ok(cursor);
    const last = first.details.jobs.at(-1)!;
    assert.equal(cursor, last.id);
    assert.ok(textResult(first).includes(last.id));
    assert.ok(textResult(first).length <= 100_000);
    // A job inserted before the cursor between calls must not shift the page boundary.
    jobs.unshift({...statusJob("inserted"), createdAt: -1});
    const rest = subagentToolResult(jobs, {tree: true, afterJobId: cursor});
    assert.deepEqual([...first.details.jobs, ...rest.details.jobs].map((job) => job.id), jobs.slice(1).map((job) => job.id));
    assert.ok(textResult(rest).includes(`(${jobs.at(-1)!.id})`));
    assert.equal(rest.details.nextAfterJobId, undefined);
});

function statusJob(id: string): SubagentJobSnapshot {
    return {
        id, depth: 0, createdAt: 0, status: SubagentJobStatus.FAILED,
        role: "worker", task: "task ".repeat(2_000), capabilities: [], cwd: "/",
        reasoningSkill: SubagentReasoningSkill.MID, reasoningAmount: SubagentReasoningAmount.MID,
        turns: 1, output: id + "a".repeat(49_980) + " answer ends", error: "provider failed",
    };
}

function plainTheme(): Theme {
    return {
        fg: (_color: string, text: string) => text,
        bold: (text: string) => text,
    } as unknown as Theme;
}

function renderContext(
    args: unknown,
    state: Record<string, unknown> = {},
    expanded = false,
): any {
    return {
        args,
        state,
        toolCallId: "test-call",
        cwd: process.cwd(),
        invalidate() {
        },
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded,
        showImages: false,
        isError: false,
    };
}

function numberedLines(count: number): string {
    return numberedLineArray(count, 1).join("\n");
}

function numberedLineArray(count: number, start: number): string[] {
    return Array.from({length: count}, (_, index) => `line ${index + start}`);
}

function invoke(tool: ToolDefinition<any, any>, params: unknown): Promise<unknown> {
    const context = {
        cwd: process.cwd(),
        sessionManager: {getSessionId: () => "subagent-tool-test-agent"},
    } as ExtensionContext;
    return tool.execute(
        "test-call",
        params,
        undefined,
        undefined,
        {
            ...context,
            tools: [],
            async executeTool() { throw new Error("Unexpected nested tool execution"); },
        } satisfies ExtensionToolContext,
    );
}

function textResult(result: unknown): string {
    if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
    return result.content
        .filter((part): part is { type: "text"; text: string } => (
            typeof part === "object"
            && part !== null
            && "type" in part
            && part.type === "text"
            && "text" in part
            && typeof part.text === "string"
        ))
        .map((part) => part.text)
        .join("\n");
}
