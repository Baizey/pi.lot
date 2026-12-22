import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {type ExtensionAPI, type ExtensionToolContext, SessionManager} from "@earendil-works/pi-coding-agent";
import {memoryDirectory} from "../src/memory/MemoryPath.js";
import {PolicyEngine} from "../src/policy/PolicyEngine.js";
import {PolicyRuntime} from "../src/policy/PolicyRuntime.js";
import {encodeNativeFilesystemPolicySnapshot} from "../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {replaceNativeFilesystemSnapshotFile} from "../src/policy/path/native/NativeFilesystemSnapshotFile.js";
import {
    type Policy,
    PolicyAccessType,
    PolicyArea,
    PolicyFallbackResponse,
    PolicyLifetime,
    PolicyResponse,
} from "../src/policy/types.js";
import type {PilotSessionRuntimeInterface} from "../src/runtime/PilotSessionRuntime.js";
import {EditTool} from "../src/tools/builtin/EditTool.js";
import {ReadTool} from "../src/tools/builtin/ReadTool.js";
import {WriteTool} from "../src/tools/builtin/WriteTool.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {UiDecisionFlowManager} from "../src/tui/UiDecisionFlowManager.js";

const accesses = [PolicyAccessType.FS_READ, PolicyAccessType.FS_WRITE, PolicyAccessType.FS_MMAP];

function fixture(t: TestContext) {
    const home = mkdtempSync(path.join(os.tmpdir(), "pilot-memory-access-"));
    t.after(() => rmSync(home, {recursive: true, force: true}));
    t.mock.method(os, "homedir", () => home);
    const root = memoryDirectory();
    assert.equal(root, path.join(home, ".pilot", "memory"));
    const database = path.join(root, "memory.sqlite");
    const settings = path.join(root, "settings.json");
    const sessionManager = SessionManager.inMemory(home);
    const agent = sessionManager.getSessionId();
    const rule = (pattern: string, response: PolicyResponse): Policy => ({
        pattern,
        info: Object.fromEntries(accesses.map(access => [access, PolicyEngine.createStatus(
            access, PolicyLifetime.LOCAL, response, "explicit local rule",
        )])),
    });
    const policy = new PolicyRuntime(agent, {
        initializeSchema() {},
        loadPolicies: () => [rule(database, PolicyResponse.ALLOWED), rule(settings, PolicyResponse.DENIED)],
        upsertPolicies() {assert.fail("unexpected policy update");},
        deletePolicy() {assert.fail("unexpected policy deletion");},
    }, {
        async resolveQueuedPolicy() {assert.fail("unexpected prompt");},
    });
    t.after(() => policy.beginShutdown());
    return {agent, sessionManager, home, root, database, settings, policy};
}

test("memory paths follow explicit and inherited rules and ordinary fallbacks in direct and Bash tools", async t => {
    const {agent, home, root, database, settings, policy} = fixture(t);
    const areas = [PolicyArea.fs_read, PolicyArea.fs_write, PolicyArea.fs_mmap_paths];
    for (const fallback of [PolicyFallbackResponse.allow, PolicyFallbackResponse.deny]) {
        for (const area of areas) policy.setDefaultResponse(area, fallback);
        const unmatched = fallback === PolicyFallbackResponse.allow ? PolicyResponse.ALLOWED : PolicyResponse.DENIED;
        const child = "child-" + fallback;
        policy.registerPolicyPrincipal(child, agent, areas);
        for (const principal of [agent, child]) {
            const view = policy.beginNativeFilesystemToolCall(principal, {toolName: "bash"});
            t.after(() => view.close());
            const snapshot = view.baseSnapshot();
            const file = path.join(home, "policy.snapshot");
            replaceNativeFilesystemSnapshotFile(file, snapshot);
            assert.deepEqual(readFileSync(file), encodeNativeFilesystemPolicySnapshot(snapshot));
            const evaluate = policy.beginToolCall(principal);
            for (const access of accesses) {
                for (const [target, expected] of [
                    [database, PolicyResponse.ALLOWED], [settings, PolicyResponse.DENIED],
                    [path.dirname(root), unmatched], [root, unmatched], [database + "-wal", unmatched],
                ] as const) {
                    const context = `${principal}: ${access} ${target} (fallback: ${fallback})`;
                    assert.equal((await evaluate(target, access)).matchedStatus, expected, context);
                    assert.equal(view.currentPolicyResult(target, access)?.matchedStatus, expected, context);
                }
            }
        }
    }
    assert.equal(existsSync(root), false);
});

test("built-ins can use a granted memory file but still respect a denial", async t => {
    const {sessionManager, home, root, database, settings, policy} = fixture(t);
    mkdirSync(root, {recursive: true});
    writeFileSync(settings, "unchanged");
    const ctx = {cwd: home, sessionManager} as unknown as ExtensionToolContext;
    const runtime: PilotSessionRuntimeInterface = {
        policyRuntime: policy,
        decisionFlows: new UiDecisionFlowManager(ctx),
        fullNetworkInspection: true,
        setFullNetworkInspection() {assert.fail("unexpected network change");},
        beginShutdown: () => policy.beginShutdown(),
        close: () => policy.beginShutdown(),
    };
    const rows = new ToolDisplayRows();
    const pi = {} as ExtensionAPI;
    const read = new ReadTool(pi, () => runtime, rows).toolDefinition();
    const edit = new EditTool(pi, () => runtime, rows).toolDefinition();
    const write = new WriteTool(pi, () => runtime, rows).toolDefinition();
    await write.execute("write", {path: database, content: "fixture"}, undefined, undefined, ctx);
    await edit.execute("edit", {
        path: database, edits: [{oldText: "fixture", newText: "modified"}],
    }, undefined, undefined, ctx);
    const result = await read.execute("read", {path: database}, undefined, undefined, ctx);
    assert.deepEqual(result.content, [{type: "text", text: "modified"}]);
    await assert.rejects(read.execute("read", {path: settings}, undefined, undefined, ctx), /ACCESS DENIED/);
    await assert.rejects(write.execute("write", {path: settings, content: "new"}, undefined, undefined, ctx), /ACCESS DENIED/);
    assert.equal(readFileSync(settings, "utf8"), "unchanged");
});
