import assert from "node:assert/strict";
import {fstatSync, readFileSync} from "node:fs";
import {constants} from "node:os";
import {open, readFile, rename} from "node:fs/promises";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {benchmark} from "./benchmark.js";
import {withController} from "./controller.js";
import {checkLateApproval, checkWire} from "./wire-checks.js";

const agent = "kernel-read-test";
const target = "/trees/policy/plain";
const denied = {code: "EACCES"};
const db = {
    initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {},
};

async function checkRuntime() {
    const prompts: string[] = [];
    const approvals = scriptedPolicyApproval((uri, accessType) => {
        assert.equal(accessType, PolicyAccessType.FS_READ);
        assert.equal(uri, target);
        prompts.push(uri);
        return {
            uri, accessType, lifetime: PolicyLifetime.ONCE, reason: "scripted read",
            status: prompts.length === 1 ? PolicyResponse.ALLOWED : PolicyResponse.DENIED,
        };
    });
    const runtime = new PolicyRuntime(agent, db, approvals);
    const set = (response: PolicyFallbackResponse) => runtime.setDefaultResponse(PolicyArea.fs_read, response);
    const mounted = async (index: number, test: (path: string) => Promise<void>) => {
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(index, {cwd: "/trees", policyView: view},
                (_, source) => test(source + "/policy/plain"));
        } finally {
            view.close();
        }
    };
    try {
        set(PolicyFallbackResponse.ask_user);
        await mounted(5, async path => {
            assert.equal(await readFile(path, "utf8"), "ok");
            assert.equal(await readFile(path, "utf8"), "ok");
            assert.equal(prompts.length, 1);
            // A new base decision outranks the existing call-local grant.
            set(PolicyFallbackResponse.deny);
            await assert.rejects(readFile(path), denied);
        });
        set(PolicyFallbackResponse.ask_user);
        await mounted(6, async path => {
            await assert.rejects(readFile(path), denied);
            assert.equal(prompts.length, 2);
        });
        set(PolicyFallbackResponse.allow);
        await mounted(7, async path => {
            const file = await open(path, "r");
            try {
                assert.equal((await file.read(Buffer.alloc(2), 0, 2, 0)).bytesRead, 2);
                set(PolicyFallbackResponse.deny);
                await assert.rejects(file.read(Buffer.alloc(2), 0, 2, 0), denied);
                set(PolicyFallbackResponse.allow);
                assert.equal(await readFile(path, "utf8"), "ok");
                await rename("/trees/policy/replacement", target);
                await assert.rejects(file.read(Buffer.alloc(2), 0, 2, 0), {errno: -constants.errno.ESTALE});
                assert.equal(await readFile(path, "utf8"), "new");
            } finally {
                await file.close();
            }
        });
        await mounted(8, async path => {
            await assert.rejects(open(path, "w"), {code: "EROFS"});
            await assert.rejects(readFile(path + "-link"), {code: /^(EACCES|ELOOP)$/});
            await assert.rejects(readFile(path + "-hard"), denied);
        });
    } finally {
        runtime.beginShutdown();
    }
}

async function checkCancellation() {
    const abort = new AbortController();
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(async (uri, access, signal) => {
        assert.equal(uri, target);
        assert.equal(access, PolicyAccessType.FS_READ);
        abort.abort();
        signal?.throwIfAborted();
        throw new Error("Cancelled");
    }));
    runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.ask_user);
    const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
    let cancelled = false;
    try {
        await assert.rejects(withController(9, {cwd: "/trees", policyView: view, signal: abort.signal},
            async (_, source) => {
                await assert.rejects(readFile(source + "/policy/plain"), denied);
                cancelled = abort.signal.aborted;
            }), {name: "AbortError"});
        assert.ok(cancelled);
    } finally {
        view.close();
        runtime.beginShutdown();
    }
}

assert.equal(process.getuid?.(), 1000);
assert.ok(readFileSync("/proc/self/mountinfo", "utf8").includes(" - pilot_ro "));
for (let fd = 100; fd < 118; fd++) assert.ok(fstatSync(fd).isCharacterDevice());
checkWire();
await checkLateApproval();
console.log("PASS stale approval rejected and missing grant denied");
console.log("PASS snapshot precedence, protected tree, isolation, conflicting and malformed updates");
await checkRuntime();
console.log("PASS live PolicyRuntime, ONCE approval and denial, retained reads, replacement and links");
await checkCancellation();
console.log("PASS cancellation during approval");
await benchmark();
for (let fd = 100; fd < 118; fd++) assert.throws(() => fstatSync(fd), {code: "EBADF"});
console.log("PASS kernel read experiment");
