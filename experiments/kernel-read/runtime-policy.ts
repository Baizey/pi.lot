import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {constants} from "node:os";
import {createInterface} from "node:readline";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    type Policy, PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";
import {checkpoint} from "./resources.js";
import {testMount, withNativeFuseFilesystem} from "./adapter.js";
import {acquire, live, total} from "./lease.js";

// Occupy only the second slot. A failure to provision the runtime must
// unwind the first mount and must never start the worker on another route.
async function checkPairRollback() {
    const agent = "kernel-pair-test";
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => assert.fail("Unexpected prompt")));
    const busy = acquire(42, "runtime");
    try {
        runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.deny);
        runtime.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.deny);
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        const before = total();
        try {
            await assert.rejects(testMount(10, () => withNativeFuseFilesystem({
                cwd: "/trees", policyView: view, signal: AbortSignal.timeout(10_000),
            }, async () => assert.fail("Worker launched despite failed runtime mount"))),
                new RegExp("Guest refused view 42 with result -" + constants.errno.EBUSY));
            assert.equal(total(), before + 1);
            assert.equal(live(), 1);
        } finally {
            view.close();
        }
    } finally {
        busy.release();
        runtime.beginShutdown();
    }
}

async function checkRevocation(source: string, runtime: PolicyRuntime) {
    const child = spawn("/runtime-checks", [source], {timeout: 15_000, stdio: ["pipe", "pipe", "inherit"]});
    const closed = once(child, "close");
    const lines = createInterface({input: child.stdout});
    const seen: string[] = [];
    try {
        for await (const line of lines) {
            assert.equal(line, ["UNKNOWN", "DENY"][seen.length]);
            seen.push(line);
            if (line === "UNKNOWN") {
                runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.ask_user);
                child.stdin.write("u");
            } else {
                runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.deny);
                child.stdin.end("d");
            }
        }
        assert.deepEqual(await closed, [0, null], "Runtime execution probe");
        assert.deepEqual(seen, ["UNKNOWN", "DENY"]);
    } finally {
        lines.close();
        if (child.exitCode === null && !child.signalCode) child.kill();
        await closed;
    }
}

export async function checkRuntimePolicy() {
    const clean = checkpoint();
    await checkPairRollback();
    await clean();
    const agent = "kernel-runtime-test";
    const accessType = PolicyAccessType.FS_READ;
    const blocked: Policy = {
        pattern: "/usr/bin/git", info: {[accessType]: {
            accessType, status: PolicyResponse.DENIED, lifetime: PolicyLifetime.LOCAL, reason: "runtime test",
        }},
    };
    const db = {initializeSchema() {}, loadPolicies: () => [blocked], upsertPolicies() {}, deletePolicy() {}};
    let prompts = 0;
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => {
        prompts++;
        return assert.fail("Unexpected runtime prompt");
    }));
    try {
        runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.deny);
        runtime.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.deny);
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(105, {
                cwd: "/trees", policyView: view, signal: AbortSignal.timeout(20_000),
            }, (_, source) => checkRevocation(source, runtime), "runtime");
        } finally {
            view.close();
        }
        assert.equal(prompts, 0);
    } finally {
        runtime.beginShutdown();
    }
    await clean();
    console.log("PASS runtime execution, private mappings, write protection and read revocation");
}
