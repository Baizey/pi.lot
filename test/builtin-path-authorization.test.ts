import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {pathToFileURL} from "node:url";
import {createReadToolDefinition, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition} from "@earendil-works/pi-coding-agent";
import {
    PolicyAccessType,
    PolicyLifetime,
    PolicyResolutionSource,
    PolicyResponse,
    PolicyResult,
} from "../src/policy/types.js";
import type {PolicyToolCallContext} from "../src/policy/AgentPolicyDecisionFlow.js";
import {PolicyRuntime} from "../src/policy/PolicyRuntime.js";
import type {PilotSessionRuntimeInterface} from "../src/runtime/PilotSessionRuntime.js";
import {EditTool} from "../src/tools/builtin/EditTool.js";
import {ReadTool} from "../src/tools/builtin/ReadTool.js";
import {WriteTool} from "../src/tools/builtin/WriteTool.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {UiDecisionFlowManager} from "../src/tui/UiDecisionFlowManager.js";

test("cached file tools preserve literal @ and Unicode spaces in each child cwd", async t => {
    const fixture = new FileAuthorizationFixture(t);
    const name = "@meeting　notes.txt";
    for (const child of ["first", "second"]) {
        const ctx = fixture.context(path.join(fixture.cwd, child), child);
        const target = path.join(ctx.cwd, name);
        const write = () => invoke(fixture.write, {path: name, content: "original"}, ctx);
        const edit = () => invoke(fixture.edit, {
            path: name, edits: [{oldText: "original", newText: "changed"}],
        }, ctx);
        const read = () => invoke(fixture.read, {path: name}, ctx);
        await write();
        assert.equal(textResult(await read()), "original");
        await edit();
        assert.equal(readFileSync(target, "utf8"), "changed");
        fixture.deniedPaths.add(target);
        await assert.rejects(write(), /ACCESS DENIED/);
        await assert.rejects(read(), /ACCESS DENIED/);
        await assert.rejects(edit(), /ACCESS DENIED/);
        assert.equal(readFileSync(target, "utf8"), "changed");
        const checks = fixture.evaluations.filter(call => call.agent === child);
        const accesses = [PolicyAccessType.FS_WRITE, PolicyAccessType.FS_READ, PolicyAccessType.FS_WRITE];
        assert.deepEqual(checks.map(call => [call.path, call.accessType]), [...accesses, ...accesses].map(type => [target, type]));
    }
});

test("denied writes cannot create parents and a denied exact match stops fallback", async t => {
    const fixture = new FileAuthorizationFixture(t);
    const exact = path.join(fixture.cwd, "meeting　notes.txt");
    const other = path.join(fixture.cwd, "meeting notes.txt");
    writeFileSync(exact, "original");
    writeFileSync(other, "original");
    fixture.deniedPaths.add(exact);
    await assert.rejects(invoke(fixture.read, {path: exact}, fixture.context()), /ACCESS DENIED/);
    await assert.rejects(invoke(fixture.edit, {
        path: exact, edits: [{oldText: "original", newText: "changed"}],
    }, fixture.context()), /ACCESS DENIED/);
    const nested = path.join(fixture.cwd, "@new", "meeting　notes.txt");
    fixture.deniedPaths.add(nested);
    await assert.rejects(invoke(fixture.write, {path: nested, content: "new"}, fixture.context()), /ACCESS DENIED/);
    assert.equal(existsSync(path.dirname(nested)), false);
    assert.deepEqual(fixture.evaluations.map(call => call.path), [exact, exact, nested]);
    assert.equal(readFileSync(exact, "utf8"), "original");
    assert.equal(readFileSync(other, "utf8"), "original");
});

const FALLBACK_VARIANTS = [
    {name: "Unicode space", requested: "meeting　notes.txt", actual: "meeting notes.txt"},
    {name: "AM/PM whitespace", requested: "Screenshot 10.00 PM.txt", actual: "Screenshot 10.00\u202FPM.txt"},
    {name: "NFD", requested: "Caf\u00e9.txt", actual: "Cafe\u0301.txt"},
    {name: "curly apostrophe", requested: "person's.txt", actual: "person\u2019s.txt"},
    {name: "NFD and curly apostrophe", requested: "Caf\u00e9 d'\u00e9cran.txt", actual: "Cafe\u0301 d\u2019e\u0301cran.txt"},
];

test("read and edit authorize the exact native fallback target, including explicit denials", async (t) => {
    for (const variant of FALLBACK_VARIANTS) {
        await t.test(variant.name, async (t) => {
            const fixture = new FileAuthorizationFixture(t);
            const actual = path.join(fixture.cwd, variant.actual);
            writeFileSync(actual, "fixture fallback contents");
            const params = {path: variant.requested};
            const native = await createReadToolDefinition(fixture.cwd).execute("native", params, undefined, undefined, fixture.context());
            assert.equal(textResult(native), "fixture fallback contents", "the native fallback must exist");

            // The requested spelling is allowed; only the actual fallback target is denied.
            fixture.deniedPaths.add(actual);
            await assert.rejects(invoke(fixture.read, params, fixture.context()), /ACCESS DENIED/);
            assert.equal(fixture.evaluations.at(-1)?.path, actual);
            const edit = () => invoke(fixture.edit, {
                ...params, edits: [{oldText: "fixture fallback contents", newText: "changed"}],
            }, fixture.context());
            await assert.rejects(edit(), /ACCESS DENIED/);
            assert.equal(fixture.evaluations.at(-1)?.path, actual);
            assert.equal(fixture.evaluations.at(-1)?.accessType, PolicyAccessType.FS_WRITE);
            assert.equal(readFileSync(actual, "utf8"), "fixture fallback contents");

            fixture.deniedPaths.clear();
            const allowed = await invoke(fixture.read, params, fixture.context());
            assert.deepEqual(allowed, native, "authorization must not disable fallback or change the native output");
            await edit();
            assert.equal(readFileSync(actual, "utf8"), "changed");
            assert.equal(existsSync(path.join(fixture.cwd, params.path)), false);
        });
    }
});

test("a policy lookup failure is not a missing file", async t => {
    const fixture = new FileAuthorizationFixture(t);
    const {requested, actual} = FALLBACK_VARIANTS[0]!;
    writeFileSync(path.join(fixture.cwd, actual), "other spelling");
    const failure = Object.assign(new Error("Missing policy resource"), {code: "ENOENT"});
    t.mock.method(fixture.policyRuntime, "once", async () => { throw failure; }, {times: 1});
    await assert.rejects(invoke(fixture.read, {path: requested}, fixture.context()), /Missing policy resource/);
    assert.equal(fixture.evaluations.length, 0);
});

test("a queued write cannot overtake a fallback edit waiting for approval", {timeout: 5000}, async t => {
    const fixture = new FileAuthorizationFixture(t);
    const {requested, actual} = FALLBACK_VARIANTS[0]!;
    const target = path.join(fixture.cwd, actual);
    writeFileSync(target, "original");
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const approval = new Promise<void>(resolve => { release = resolve; });
    const authorize = fixture.policyRuntime.once.bind(fixture.policyRuntime);
    t.mock.method(fixture.policyRuntime, "once", async (...args: Parameters<PolicyRuntime["once"]>) => {
        const result = await authorize(...args);
        if (args[1] === target && args[4]?.toolName === "edit") {
            entered();
            await approval;
        }
        return result;
    });
    const edit = invoke(fixture.edit, {path: requested, edits: [{oldText: "original", newText: "edited"}]}, fixture.context());
    await pending;
    const write = invoke(fixture.write, {path: actual, content: "last"}, fixture.context());
    await new Promise<void>(resolve => setImmediate(resolve));
    const overtook = fixture.evaluations.some(call => call.toolCall.toolName === "write");
    release();
    await Promise.all([edit, write]);
    assert.equal(overtook, false);
    assert.equal(readFileSync(target, "utf8"), "last");
});

test("cached read fallback operations retain each concurrent invoking cwd, principal and call context", async (t) => {
    const fixture = new FileAuthorizationFixture(t);
    const variant = FALLBACK_VARIANTS[0]!;
    const controller = new AbortController();
    const contexts = ["first", "second"].map((name) => {
        const cwd = path.join(fixture.cwd, name);
        mkdirSync(cwd);
        writeFileSync(path.join(cwd, variant.actual), name);
        return fixture.context(cwd, `session-${name}`);
    });
    const results = await Promise.all(contexts.map((ctx, index) => fixture.read.execute(
        `call-${index}`, {path: variant.requested}, controller.signal, undefined, ctx,
    )));
    assert.deepEqual(results.map(textResult), ["first", "second"]);
    for (const [index, ctx] of contexts.entries()) {
        const agent = ctx.sessionManager.getSessionId();
        assert.deepEqual(fixture.evaluations.filter(call => call.agent === agent), [variant.requested, variant.actual].map(name => ({
            agent, path: path.join(ctx.cwd, name), accessType: PolicyAccessType.FS_READ, signal: controller.signal,
            toolCall: {
                toolCallId: `call-${index}`, toolName: "read",
                command: `read ${path.join(ctx.cwd, name)}`, purpose: "Read file contents",
            },
        })));
    }
});

test("read preserves file URL fallback and native image structured output", async (t) => {
    const fixture = new FileAuthorizationFixture(t);
    const actual = path.join(fixture.cwd, "person\u2019s.png");
    writeFileSync(actual, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64"));
    const params = {path: pathToFileURL(path.join(fixture.cwd, "person's.png")).href};
    fixture.deniedPaths.add(actual);
    await assert.rejects(invoke(fixture.read, params, fixture.context()), /ACCESS DENIED/);
    fixture.deniedPaths.clear();
    const allowed = await invoke(fixture.read, params, fixture.context());
    const native = await createReadToolDefinition(fixture.cwd).execute("native-image", params, undefined, undefined, fixture.context());
    assert.ok(native.content.some((block) => block.type === "image"));
    assert.deepEqual(allowed, native);
    const requested = path.join(fixture.cwd, "person's.png");
    assert.deepEqual(fixture.evaluations.map(call => call.path), [requested, actual, requested, actual]);
});

test("read prefers an existing exact spelling and preserves ordinary nonexistent path errors", async (t) => {
    const fixture = new FileAuthorizationFixture(t);
    const variant = FALLBACK_VARIANTS[2]!;
    const exact = path.join(fixture.cwd, variant.requested);
    const fallback = path.join(fixture.cwd, variant.actual);
    writeFileSync(exact, "exact spelling");
    writeFileSync(fallback, "fallback spelling");
    fixture.deniedPaths.add(fallback);
    assert.equal(textResult(await invoke(fixture.read, {path: variant.requested}, fixture.context())), "exact spelling");
    const missing = path.join(fixture.cwd, "nonexistent.txt");
    await assert.rejects(invoke(fixture.read, {path: "nonexistent.txt"}, fixture.context()), (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && "path" in error);
        assert.equal(error.code, "ENOENT");
        assert.equal(error.path, missing);
        return true;
    });
    fixture.deniedPaths.add(missing);
    await assert.rejects(invoke(fixture.read, {path: "nonexistent.txt"}, fixture.context()), /ACCESS DENIED/);
    assert.deepEqual(fixture.evaluations.map((call) => call.path), [exact, missing, missing]);
});

test("read cancellation settles while fallback authorization is pending", {timeout: 5000}, async (t) => {
    const fixture = new FileAuthorizationFixture(t);
    const variant = FALLBACK_VARIANTS[0]!;
    const actual = path.join(fixture.cwd, variant.actual);
    writeFileSync(actual, "fixture contents");
    const controller = new AbortController();
    let entered!: () => void;
    const authorizing = new Promise<void>((resolve) => {entered = resolve;});
    let release!: () => void;
    const approval = new Promise<void>((resolve) => {release = resolve;});
    const authorize = fixture.policyRuntime.once.bind(fixture.policyRuntime);
    t.mock.method(fixture.policyRuntime, "once", async (...args: Parameters<PolicyRuntime["once"]>) => {
        const result = await authorize(...args);
        if (args[1] === actual) {
            entered();
            await approval;
        }
        return result;
    });
    const pending = fixture.read.execute("cancelled-read", {path: variant.requested}, controller.signal, undefined, fixture.context());
    const rejected = assert.rejects(pending, /aborted/i);
    try {
        await authorizing;
        controller.abort();
        await rejected;
        assert.equal(fixture.evaluations.at(-1)?.path, actual);
        assert.equal(fixture.evaluations.at(-1)?.signal, controller.signal);
    } finally {
        release();
        // Let Pi's operation continuation observe cancellation before removing the fixtures.
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
});

class FileAuthorizationFixture {
    readonly cwd = mkdtempSync(path.join(os.tmpdir(), "pilot-read-authorization-"));
    readonly deniedPaths = new Set<string>();
    readonly evaluations: Array<{
        agent: string;
        path: string;
        accessType: PolicyAccessType;
        signal: AbortSignal | undefined;
        toolCall: PolicyToolCallContext;
    }> = [];
    readonly policyRuntime: PolicyRuntime;
    readonly read: ReturnType<ReadTool["toolDefinition"]>;
    readonly edit: ReturnType<EditTool["toolDefinition"]>;
    readonly write: ReturnType<WriteTool["toolDefinition"]>;

    constructor(t: TestContext) {
        t.after(() => rmSync(this.cwd, {recursive: true, force: true}));
        this.policyRuntime = new PolicyRuntime("read-fixture", {
            initializeSchema() {},
            loadPolicies: () => [],
            upsertPolicies() {throw new Error("Unexpected policy persistence");},
            deletePolicy() {throw new Error("Unexpected policy deletion");},
        }, {
            async resolveQueuedPolicy() {throw new Error("Unexpected policy approval");},
        });
        t.after(() => this.policyRuntime.beginShutdown());
        t.mock.method(this.policyRuntime, "once", async (
            agent: string, evaluatedPath: string, accessType: PolicyAccessType,
            signal: AbortSignal | undefined, toolCall: PolicyToolCallContext = {},
        ) => {
            this.evaluations.push({agent, path: evaluatedPath, accessType, signal, toolCall});
            return PolicyResult.of({
                evaluatedUri: evaluatedPath,
                evaluatedAccessType: accessType,
                matchedPattern: evaluatedPath,
                matchedLifetime: PolicyLifetime.ONCE,
                matchedStatus: this.deniedPaths.has(evaluatedPath) ? PolicyResponse.DENIED : PolicyResponse.ALLOWED,
                matchedReason: "fixture explicit denial",
                resolutionSource: PolicyResolutionSource.SYSTEM,
            });
        });
        const runtime: PilotSessionRuntimeInterface = {
            policyRuntime: this.policyRuntime,
            decisionFlows: new UiDecisionFlowManager(this.context()),
            fullNetworkInspection: true,
            setFullNetworkInspection() {throw new Error("Unexpected network configuration");},
            beginShutdown: () => this.policyRuntime.beginShutdown(),
            close: () => this.policyRuntime.beginShutdown(),
        };
        const pi = {} as ExtensionAPI;
        const rows = new ToolDisplayRows();
        this.read = new ReadTool(pi, () => runtime, rows).toolDefinition();
        this.edit = new EditTool(pi, () => runtime, rows).toolDefinition();
        this.write = new WriteTool(pi, () => runtime, rows).toolDefinition();
    }

    context(cwd = this.cwd, agent = "read-fixture"): ExtensionToolContext {
        return {
            cwd,
            sessionManager: {getSessionId: () => agent},
            tools: [],
            async executeTool() {throw new Error("Unexpected nested tool execution");},
        } as unknown as ExtensionToolContext;
    }
}

function invoke(
    definition: ToolDefinition<any, any>,
    params: unknown,
    ctx: ExtensionToolContext,
): Promise<unknown> {
    return definition.execute("test-call", params, undefined, undefined, ctx);
}

function textResult(result: unknown): string {
    if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
    return result.content
        .filter((part): part is {type: "text"; text: string} => (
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
