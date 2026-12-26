import assert from "node:assert/strict";
import {execFile, spawn} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {acquire, idle, live, peak, total, transport} from "./lease.js";
import {constants} from "node:os";
import {access, chmod, constants as fs, open, readFile, rename} from "node:fs/promises";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {checkWritePolicy} from "./write-policy.js";
import {checkOperationPolicy} from "./operation-policy.js";
import {checkOperationWire} from "./operation-wire.js";
import {checkRemovalPolicy} from "./removal-policy.js";
import {checkRuntimePolicy} from "./runtime-policy.js";
import {checkRenamePolicy} from "./rename-policy.js";
import {checkTreePolicy} from "./tree-policy.js";
import {checkLinkPolicy} from "./link-policy.js";
import {checkCowPolicy} from "./cow-policy.js";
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
            // Probes cannot ask for access or install a call-local decision.
            await access(path, fs.F_OK);
            await assert.rejects(access(path, fs.R_OK), denied);
            assert.deepEqual(prompts, []);
            assert.equal(await readFile(path, "utf8"), "ok");
            await access(path, fs.R_OK);
            assert.equal(await readFile(path, "utf8"), "ok");
            assert.equal(prompts.length, 1);
            // A new base decision outranks the existing call-local grant.
            set(PolicyFallbackResponse.deny);
            await access(path, fs.F_OK);
            await assert.rejects(access(path, fs.R_OK), denied);
            await assert.rejects(readFile(path), denied);
        });
        set(PolicyFallbackResponse.ask_user);
        await mounted(6, async path => {
            await assert.rejects(access(path, fs.R_OK), denied);
            assert.equal(prompts.length, 1);
            await assert.rejects(readFile(path), denied);
            await assert.rejects(access(path, fs.R_OK), denied);
            assert.equal(prompts.length, 2);
        });
        set(PolicyFallbackResponse.allow);
        await mounted(7, async path => {
            const file = await open(path, "r");
            try {
                assert.equal((await file.read(Buffer.alloc(2), 0, 2, 0)).bytesRead, 2);
                await file.sync();
                await file.datasync();
                set(PolicyFallbackResponse.deny);
                await assert.rejects(file.read(Buffer.alloc(2), 0, 2, 0), denied);
                await assert.rejects(file.sync(), denied);
                await assert.rejects(file.datasync(), denied);
                set(PolicyFallbackResponse.allow);
                await access(path, fs.R_OK);
                assert.equal(await readFile(path, "utf8"), "ok");
                await chmod(target, 0);
                await assert.rejects(access(path, fs.R_OK), denied);
                await assert.rejects(file.read(Buffer.alloc(2), 0, 2, 0), denied);
                await assert.rejects(file.sync(), denied);
                await assert.rejects(readFile(path), denied);
                await chmod(target, 0o644);
                await access(path, fs.R_OK);
                assert.equal((await file.read(Buffer.alloc(2), 0, 2, 0)).bytesRead, 2);
                await rename("/trees/policy/replacement", target);
                await assert.rejects(file.read(Buffer.alloc(2), 0, 2, 0), {errno: -constants.errno.ESTALE});
                await assert.rejects(file.datasync(), {errno: -constants.errno.ESTALE});
                assert.equal(await readFile(path, "utf8"), "new");
            } finally {
                await file.close();
            }
        });
        await mounted(8, async path => {
            await assert.rejects(open(path, "w"), {code: "EROFS"});
            assert.equal(await readFile(path + "-link", "utf8"), "new");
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
idle();
assert.equal(total(), 0);
checkWire();
await checkLateApproval();
console.log("PASS stale approval rejected and missing grant denied");
console.log("PASS snapshot precedence, protected tree, isolation, conflicting and malformed updates");
await checkRuntime();
await checkLinkPolicy();
console.log("PASS live PolicyRuntime, ONCE, retained reads, permissions, replacement and links");
await checkCancellation();
console.log("PASS cancellation during approval");
idle();

async function checkBroker() {
    const {EBUSY, EINVAL, ENOENT, ENOSPC, EPROTO} = constants.errno;
    assert.equal(transport.request(2, 42), -ENOENT);
    assert.equal(transport.request(1, 128), -EINVAL);
    // Simulate descriptor exhaustion without changing process limits.
    assert.equal(transport.request(1, 42, false), -EPROTO);
    assert.equal(transport.request(7, 42, false), -EPROTO);
    idle();
    const old = acquire(42);
    const pin = await open(old.source, 0x200000); // Linux O_PATH pins the mount without a read grant.
    try {
        const releasing = old.releaseAfterWorker();
        assert.equal(live(), 1);
        await pin.close();
        await releasing;
    } finally {
        await pin.close();
        old.release();
    }
    console.log("PASS dropped descriptor, busy unmount and duplicate release");
    const leases: ReturnType<typeof acquire>[] = [];
    try {
        for (let i = 0; i < 16; i++) leases.push(acquire(42 + i));
        old.release(); // Duplicate close must not touch the new owner of slot 42.
        assert.equal(transport.request(1, 42), -EBUSY);
        assert.equal(transport.request(1, 58), -ENOSPC);
        assert.equal(live(), 16);
        assert.equal(peak(), 16);
    } finally {
        for (const lease of leases) lease.release();
    }
    idle();
}

async function checkConcurrent() {
    const tasks = Array.from({length: 6}, async (_, i) => {
        const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => assert.fail("Unexpected prompt")));
        runtime.setDefaultResponse(PolicyArea.fs_read, i % 2 ? PolicyFallbackResponse.deny : PolicyFallbackResponse.allow);
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(32 + i, {cwd: "/trees", policyView: view, signal: AbortSignal.timeout(15_000)},
                async (_, source) => {
                    const path = source + "/policy/plain";
                    for (let j = 0; j < 5; j++) {
                        if (i % 2) await assert.rejects(readFile(path), denied);
                        else assert.equal(await readFile(path, "utf8"), "new");
                    }
                });
        } finally {
            view.close();
            runtime.beginShutdown();
        }
    });
    assert.equal(live(), tasks.length);
    await Promise.all(tasks);
    idle();
}

async function checkIO() {
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => assert.fail("Unexpected prompt")));
    runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
    const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
    try {
        await withController(20, {cwd: "/trees", policyView: view}, async (_, source) => {
            const file = await open(source + "/io/pattern", "r");
            try {
                assert.equal(transport.request(2, 20), -constants.errno.EBUSY);
            } finally {
                await file.close();
            }
            const result = await promisify(execFile)("/io-checks", [source], {timeout: 15_000});
            assert.equal(result.stdout, "PASS kernel read IO\n");
            console.log(result.stdout.trim());
            const child = spawn("/mmap-checks", [source], {timeout: 15_000, stdio: ["pipe", "pipe", "inherit"]});
            const closed = once(child, "close");
            try {
                let ready = "";
                for await (const chunk of child.stdout) {
                    ready += chunk;
                    if (ready.includes("\n")) break;
                }
                assert.equal(ready, "READY\n");
                runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.deny);
                child.stdin.end("x");
                assert.deepEqual(await closed, [0, null]);
                console.log("PASS read-only mmap and fault-time revocation");
            } finally {
                if (child.exitCode === null && !child.signalCode) child.kill();
                await closed;
            }
        });
    } finally {
        view.close();
        runtime.beginShutdown();
    }
}

await checkConcurrent();
await checkBroker();
console.log("PASS concurrent views, worker pool progress, capacity and reuse");
await checkIO();
idle();
await checkWritePolicy();
await checkOperationWire();
await checkOperationPolicy();
await checkRemovalPolicy();
console.log("PASS rmdir policy, parent and child replacement and lower permissions");
await checkRuntimePolicy();
await checkRenamePolicy();
await checkTreePolicy();
await checkCowPolicy();
idle();
const writer = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => assert.fail("Unexpected prompt")));
writer.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
writer.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.allow);
writer.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.deny);
const writeView = writer.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
try {
    await withController(74, {cwd: "/trees/edit", policyView: writeView}, async (_, source) => {
        const result = await promisify(execFile)("/write-checks", [source], {timeout: 20_000});
        assert.equal(result.stdout, "PASS kernel write IO\n");
        console.log(result.stdout.trim());
        const edges = await promisify(execFile)("/edit-edges", [source], {timeout: 20_000});
        assert.equal(edges.stdout, "PASS kernel edit edges\n");
        console.log(edges.stdout.trim());
    }, "edit");
} finally {
    writeView.close();
    writer.beginShutdown();
}
idle();
await benchmark();
idle();
console.log("PASS kernel read experiment");
