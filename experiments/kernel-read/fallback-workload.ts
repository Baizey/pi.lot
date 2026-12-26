import assert from "node:assert/strict";
import {readFileSync, rmSync} from "node:fs";
import {mock} from "node:test";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import type PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import type {NativeFuseSessionBroker} from "../../src/policy/path/native/NativeFuseSessionBroker.js";
import {PolicyArea, PolicyFallbackResponse} from "../../src/policy/types.js";
import {testMount, withNativeFuseFilesystem, workerBindMountArguments, workerCheck} from "./adapter.js";
import {acquire, live, total} from "./lease.js";
import {checkpoint} from "./resources.js";

export async function checkFallback(bash: ToolDefinition, ctx: ExtensionToolContext,
    policy: PolicyRuntime, broker: NativeFuseSessionBroker) {
    const clean = checkpoint();
    const sentinel = "/trees/edit/fallback-count";
    const discover = "find /trees -xdev -maxdepth 2 -path /trees/large/p1 -print -quit";
    const execute = (id: string, command: string, signal = AbortSignal.timeout(45_000)) =>
        bash.execute(id, {command, purpose: "Check filesystem selection and single execution"}, signal, undefined, ctx);

    // A separate device below /trees would silently omit the matching directory.
    // Neither the command nor the default policy indicates whether that matters.
    async function discovery(stock: boolean) {
        const before = total();
        const run = () => execute("discovery-" + stock, workerCheck("none") + discover);
        const result = await (stock ? testMount(undefined, run) : run());
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "output" in data && data.exit_code === 0);
        assert.equal(data.output, "VIEW_CHECK none\n/trees/large/p1\n");
        assert.equal(total(), before);
    }
    await discovery(true);
    await clean();
    await discovery(false);
    await clean();

    // A second Bash call can start in a callback while the parent still has
    // two views. The nested call has its own policy and no kernel binds.
    const policyView = policy.beginNativeFilesystemToolCall(ctx.sessionManager.getSessionId(), {toolName: "bash"});
    try {
        await testMount("mixed", () => withNativeFuseFilesystem({
            cwd: "/trees", policyView, sessionBroker: broker, signal: AbortSignal.timeout(90_000),
        }, async () => {
            const parent = workerBindMountArguments([]);
            assert.ok(parent.includes("/trees/large") && parent.includes("/usr/bin"));
            await discovery(false);
            await discovery(true);
            assert.deepEqual(workerBindMountArguments([]), parent);
        }));
    } finally {
        policyView.close();
    }
    await clean();

    async function once(id: string, expected: "none" | "mixed", runtime: boolean, allocations: number) {
        const count = total();
        const mounted = live();
        const command = workerCheck(expected, runtime) + `
            set -eu
            echo ran >> ${sentinel}
            grep -qF '"name": "pilot"' /trees/large/p1/package.json
            exit 23
        `;
        try {
            const result = await testMount("mixed", () => execute(id, command));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.equal(data.exit_code, 23, data.output);
            assert.equal(readFileSync(sentinel, "utf8"), "ran\n");
        } finally {
            rmSync(sentinel, {force: true});
        }
        assert.equal(total(), count + allocations);
        assert.equal(live(), mounted);
    }

    const held: ReturnType<typeof acquire>[] = [];
    try {
        for (let i = 0; i < 16; ++i) held.push(acquire(26 + i));
        await assert.rejects(testMount("mixed", () =>
            execute("cancel-full", `echo cancelled >> ${sentinel}`, AbortSignal.abort())), /abort/i);
        await once("full", "none", false, 0);
        held.pop()!.release();
        await once("one-free", "mixed", false, 1);
    } finally {
        for (const view of held) view.release();
    }
    await clean();

    // Change the policy after both controllers have been acquired but before
    // the real FUSE setup and the worker's bind arguments are constructed.
    const original = broker.withFilesystem.bind(broker);
    const change: typeof original = (options, run) => {
        assert.equal(live(), 2);
        policy.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.ask_user);
        return original(options, run);
    };
    const hook = mock.method(broker, "withFilesystem", change);
    try {
        await once("policy-change", "none", false, 2);
        assert.equal(hook.mock.callCount(), 1);
    } finally {
        hook.mock.restore();
        policy.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.deny);
    }
    await clean();
    await once("recovery", "mixed", true, 2);
    await clean();
    console.log("PASS ordinary Bash discovery, capacity fallback, late policy change and no replay");
}
