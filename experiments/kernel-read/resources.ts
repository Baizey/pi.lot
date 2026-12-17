import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {testMount, workerCheck} from "./adapter.js";
import {descriptors, idle, total} from "./lease.js";

// The offline guest has no unrelated user jobs. Inspect the guest PID
// namespace, including processes reparented out of a worker's namespace.
function snapshot() {
    const processes = [];
    for (const pid of readdirSync("/proc").filter(p => /^\d+$/.test(p))) {
        try {
            const status = readFileSync("/proc/" + pid + "/status", "utf8");
            if (/^Kthread:\s+1$/m.test(status)) continue;
            const name = /^Name:\s+(.+)$/m.exec(status)?.[1];
            const zombie = /^State:\s+Z/m.test(status);
            processes.push([pid, name, zombie]);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    const files = ["/trees/edit", "/tmp", "/var/tmp", "/run/user/1000", "/home/pilot", "/dev/shm"]
        .flatMap(dir => readdirSync(dir, {recursive: true}).map(name => dir + "/" + name));
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(line => / - (fuse|pilot_ro|pilot_edit|pilot_runtime)/.test(line));
    return {processes, descriptors: descriptors(), files: files.sort(), mounts};
}

export function checkpoint() {
    idle();
    const before = snapshot();
    assert.deepEqual(before.processes.filter(p => p[2]), []);
    return async () => {
        idle();
        // Node closes child pipes on a later event-loop turn. Allow a short
        // bounded settling period but never clean up resources for the tool.
        for (let i = 0; ; i++) {
            await delay(50);
            const after = snapshot();
            try {
                assert.deepEqual(after, before);
                return;
            } catch (error) {
                if (i === 9) throw error;
            }
        }
    };
}

export async function interruptionChecks(bash: ToolDefinition, ctx: ExtensionToolContext) {
    const clean = checkpoint();
    const controller = new AbortController();
    const run = (id: string, command: string, signal = AbortSignal.timeout(30_000), timeout?: number) =>
        testMount(21, () => bash.execute(id, {
            command: workerCheck("hybrid") + command, purpose: "Verify Bash cleanup after " + id, timeout,
        }, signal, update => {
            if (id === "cancel" && update.content.some(item => item.type === "text" && item.text.includes("CHILD_READY"))) {
                controller.abort();
            }
        }, ctx));
    const before = total();
    await assert.rejects(run("pre-cancel", "exit 86", AbortSignal.abort()), /abort/i);
    assert.equal(total(), before);
    await clean();
    const error = await run("failure", "exit 7");
    const failure = error.structuredContent;
    assert.ok(failure && typeof failure === "object" && "exit_code" in failure && failure.exit_code === 7);
    await clean();
    await assert.rejects(run("cancel", "sleep 30 & echo CHILD_READY; wait",
        AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])), /abort/i);
    assert.ok(controller.signal.aborted);
    await clean();
    await assert.rejects(run("timeout", "sleep 30 & wait", undefined, 2), /timed out after 2 seconds/);
    await clean();
    const result = await run("recovery", "cat policy/plain");
    const data = result.structuredContent;
    assert.ok(data && typeof data === "object" && "exit_code" in data && data.exit_code === 0);
    assert.match(String(data.output), /^VIEW_CHECK \d+:\d+\nnew$/);
    assert.equal(total(), before + 8);
    await clean();
    const parallel = await Promise.all([22, 23].map(slot => testMount(slot, () => bash.execute(
        "parallel-" + slot, {command: workerCheck("hybrid") + "cat policy/plain", purpose: "Check independent workers"},
        AbortSignal.timeout(45_000), undefined, ctx,
    ))));
    for (const result of parallel) {
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "exit_code" in data && data.exit_code === 0);
        assert.match(String(data.output), /^VIEW_CHECK \d+:\d+\nnew$/);
    }
    assert.equal(total(), before + 12);
    await clean();
    console.log("PASS parallel Bash workers");
    console.log("PASS pre-cancel, nonzero exit, running child cancellation, timeout and recovery");
}
