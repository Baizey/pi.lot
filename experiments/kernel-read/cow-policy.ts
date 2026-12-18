import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir, readFile, rm, writeFile} from "node:fs/promises";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {PolicyArea, PolicyFallbackResponse} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";

const agent = "kernel-cow-test";
const root = "/trees/edit/cow";
const grants = [PolicyArea.fs_read, PolicyArea.fs_write, PolicyArea.fs_mmap_paths];

async function checkRevocation(source: string, runtime: PolicyRuntime, area: PolicyArea) {
    const child = spawn("/cow-checks", [source], {timeout: 15_000, stdio: ["pipe", "pipe", "inherit"]});
    const closed = once(child, "close");
    try {
        let ready = "";
        for await (const chunk of child.stdout) {
            ready += chunk;
            if (ready.includes("\n")) break;
        }
        assert.equal(ready, "READY\n");
        runtime.setDefaultResponse(area, PolicyFallbackResponse.deny);
        child.stdin.end(area === PolicyArea.fs_read ? "r" : area === PolicyArea.fs_write ? "w" : "m");
        assert.deepEqual(await closed, [0, null], `Private mapping after revoking ${area}`);
    } finally {
        if (child.exitCode === null && !child.signalCode) child.kill();
        await closed;
    }
}

export async function checkCowPolicy() {
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    let prompts = 0;
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(() => {
        prompts++;
        return assert.fail("Unexpected prompt");
    }));
    const original = Buffer.alloc(3 * 4096, "A");
    await mkdir(root);
    try {
        await writeFile(root + "/item", original, {flag: "wx", mode: 0o600});
        for (const [i, revoked] of grants.entries()) {
            for (const area of grants) runtime.setDefaultResponse(area, PolicyFallbackResponse.allow);
            const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
            try {
                await withController(82 + i, {cwd: "/trees/edit", policyView: view, signal: AbortSignal.timeout(15_000)},
                    (_, source) => checkRevocation(source, runtime, revoked), "edit");
            } finally {
                view.close();
            }
            assert.deepEqual(await readFile(root + "/item"), original);
            assert.equal(prompts, 0);
        }
    } finally {
        runtime.beginShutdown();
        await rm(root, {recursive: true});
    }
    console.log("PASS private copy-on-write mappings and read, write and mmap revocation");
}
