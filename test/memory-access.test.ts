import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {type ExtensionAPI, type ExtensionToolContext, SessionManager} from "@earendil-works/pi-coding-agent";
import {memoryDirectory} from "../src/memory/MemoryPath.js";
import {PolicyEngine} from "../src/policy/PolicyEngine.js";
import {PolicyRuntime} from "../src/policy/PolicyRuntime.js";
import {replaceNativeFilesystemSnapshotFile} from "../src/policy/path/native/NativeFilesystemSnapshotFile.js";
import {
    type Policy,
    PolicyAccessType,
    PolicyArea,
    PolicyFallbackResponse,
    PolicyLifetime,
    PolicyResolutionSource,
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
    const sessionManager = SessionManager.inMemory(home);
    const agent = sessionManager.getSessionId();
    const allow = (pattern: string): Policy => ({
        pattern,
        info: Object.fromEntries(accesses.map((access) => [access, PolicyEngine.createStatus(
            access, PolicyLifetime.LOCAL, PolicyResponse.ALLOWED, "explicit local grant",
        )])),
    });
    const policy = new PolicyRuntime(agent, {
        initializeSchema() {},
        loadPolicies: () => [allow(home), allow(path.join(root, "memory.sqlite"))],
        upsertPolicies() {assert.fail("private denials must not persist");},
        deletePolicy() {assert.fail("stored grants must not be changed");},
    }, {
        async resolveQueuedPolicy() {assert.fail("memory access must not prompt");},
    });
    t.after(() => policy.beginShutdown());
    policy.registerPolicyPrincipal("child", agent, [PolicyArea.fs_read, PolicyArea.fs_write, PolicyArea.fs_mmap_paths]);
    policy.registerPolicyPrincipal("unprivileged", agent, []);
    return {agent, sessionManager, home, root, policy};
}

test("private memory overrides exact, inherited and fallback grants without creating files for an ephemeral caller", async (t) => {
    const {agent, sessionManager, home, root, policy} = fixture(t);
    for (const area of [PolicyArea.fs_read, PolicyArea.fs_write, PolicyArea.fs_mmap_paths]) {
        policy.setDefaultResponse(area, PolicyFallbackResponse.allow);
    }
    for (const principal of [agent, "child", "unprivileged"]) {
        const evaluate = policy.beginToolCall(principal);
        for (const name of ["", "memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm", "memory.sqlite-journal",
            "settings.json", "staging/nested/file"]) {
            for (const access of accesses) {
                const result = await evaluate(path.join(root, name), access);
                assert.equal(result.matchedStatus, PolicyResponse.DENIED);
                assert.equal(result.resolutionSource, PolicyResolutionSource.SYSTEM);
                assert.match(result.matchedReason, /memory/i);
            }
        }
        assert.equal((await evaluate(path.dirname(root), PolicyAccessType.FS_WRITE)).matchedStatus, PolicyResponse.DENIED);
    }
    for (const target of [path.join(home, ".pilot", "pilot.sqlite"), `${root}-backup`]) {
        const result = await policy.once(agent, target, PolicyAccessType.FS_WRITE);
        assert.equal(result.matchedStatus, PolicyResponse.ALLOWED);
        assert.equal(result.matchedReason, "explicit local grant");
    }
    assert.equal(sessionManager.getSessionFile(), undefined);
    assert.equal(existsSync(path.dirname(root)), false);
});

test("built-ins cannot read, edit or create memory files", async (t) => {
    const {sessionManager, home, root, policy} = fixture(t);
    mkdirSync(root, {recursive: true});
    const settings = path.join(root, "settings.json");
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
    await assert.rejects(read.execute("read", {path: "@.pilot/memory/settings.json"}, undefined, undefined, ctx), /ACCESS DENIED/);
    await assert.rejects(edit.execute("edit", {
        path: settings, edits: [{oldText: "unchanged", newText: "modified"}],
    }, undefined, undefined, ctx), /ACCESS DENIED/);
    for (const target of [".pilot/memory/missing/file", ".pilot/memory/memory.sqlite-wal", ".pilot/memory/memory.sqlite"]) {
        await assert.rejects(write.execute("write", {path: target, content: "new"}, undefined, undefined, ctx), /ACCESS DENIED/);
    }
    assert.equal(readFileSync(settings, "utf8"), "unchanged");
    for (const name of ["missing", "memory.sqlite-wal", "memory.sqlite"]) {
        assert.equal(existsSync(path.join(root, name)), false);
    }
});

test("memory policy covers physical targets, directory aliases and dangling file links", async (t) => {
    const {agent, root, home, policy} = fixture(t);
    const data = path.join(home, "data");
    const physicalRoot = path.join(data, "memory");
    mkdirSync(physicalRoot, {recursive: true});
    writeFileSync(path.join(physicalRoot, "settings.json"), "unchanged");
    try {
        symlinkSync(data, path.dirname(root));
        symlinkSync(root, path.join(home, "alias"));
        symlinkSync("alias/memory.sqlite-wal", path.join(home, "dangling"));
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error;
        t.skip("fixture filesystem does not permit symlink creation");
        return;
    }
    for (const target of ["alias/settings.json", "alias/missing/file", "data/memory/settings.json", "dangling"]) {
        const result = await policy.once(agent, path.join(home, target), PolicyAccessType.FS_WRITE);
        assert.equal(result.matchedStatus, PolicyResponse.DENIED);
        assert.equal(result.matchedPattern, realpathSync.native(physicalRoot));
    }
    const read = await policy.once(agent, path.join(home, "alias/settings.json"), PolicyAccessType.FS_READ);
    assert.equal(read.matchedStatus, PolicyResponse.DENIED);
});

test("Bash publishes the protected physical tree before user rules on initial and refreshed snapshots", async (t) => {
    const {agent, root, home, policy} = fixture(t);
    mkdirSync(root, {recursive: true});
    const physicalRoot = realpathSync.native(root);
    const snapshot = path.join(home, "policy.snapshot");
    for (const principal of [agent, "child"]) {
        const view = policy.beginNativeFilesystemToolCall(principal, {toolName: "bash"});
        const publish = () => {
            replaceNativeFilesystemSnapshotFile(snapshot, view.baseSnapshot());
            const bytes = readFileSync(snapshot);
            // PILOTNP2 snapshot header, then the native deny-only private-tree record.
            assert.equal(bytes.readBigUInt64LE(8), BigInt(view.baseRevision));
            assert.deepEqual([...bytes.subarray(20, 26)], [0, 0, 0, 0, 0xff, 2]);
            assert.equal(bytes.subarray(32, 32 + bytes.readUInt32LE(28)).toString(), physicalRoot);
        };
        publish();
        for (const access of accesses) {
            const target = path.join(physicalRoot, "memory.sqlite-shm");
            const result = view.currentPolicyResult(target, access);
            assert.equal(result?.matchedStatus, PolicyResponse.DENIED);
            assert.deepEqual((await view.evaluate(target, access)).result, result);
        }
        if (principal === agent) {
            policy.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.allow);
            publish();
        }
        view.close();
    }
});
