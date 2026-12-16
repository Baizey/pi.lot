import assert from "node:assert/strict";
import {chmod, mkdir, open, readFile, readdir, rename, rm, writeFile} from "node:fs/promises";
import {constants as os} from "node:os";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";

const agent = "kernel-rename-test";
const root = "/trees/edit/renames";
const from = "/left/item";
const to = "/right/item";
const denied = {code: "EACCES"};
const stale = (error: unknown) => error instanceof Error && "errno" in error &&
    (error.errno === -os.errno.ESTALE || error.errno === -os.errno.EACCES);

async function checkReplacement(tree: string) {
    const source = await open(tree + from, "r+");
    try {
        const target = await open(tree + to, "r+");
        try {
            await rename(tree + from, tree + to);
            await assert.rejects(source.write("X", 0), stale);
            await assert.rejects(target.write("Y", 0), stale);
            await assert.rejects(readFile(tree + from), {code: "ENOENT"});
            assert.equal(await readFile(tree + to, "utf8"), "source");
        } finally {
            await target.close();
        }
    } finally {
        await source.close();
    }
}

async function checkOppositeMoves(tree: string) {
    let left = tree + "/left";
    let right = tree + "/right";
    await writeFile(left + "/a", "forward");
    await writeFile(right + "/b", "reverse");
    for (let i = 0; i < 5; i++) {
        // Drain both operations even on failure before releasing the mount.
        const moves = await Promise.allSettled([
            rename(left + "/a", right + "/a"),
            rename(right + "/b", left + "/b"),
        ]);
        for (const move of moves) if (move.status === "rejected") throw move.reason;
        [left, right] = [right, left];
    }
    for (const path of [left, right]) {
        const dir = await open(path, "r");
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    }
}

export async function checkRenamePolicy() {
    const {allow, ask_user} = PolicyFallbackResponse;
    const prompts: string[] = [];
    let denyPath: string | undefined;
    let beforeTarget: (() => Promise<void>) | undefined;
    const approvals = scriptedPolicyApproval(async (uri, accessType) => {
        assert.equal(accessType, PolicyAccessType.FS_WRITE);
        prompts.push(uri);
        if (uri === root + to) await beforeTarget?.();
        return {
            uri, accessType, lifetime: PolicyLifetime.ONCE, reason: "scripted rename",
            status: uri === denyPath ? PolicyResponse.DENIED : PolicyResponse.ALLOWED,
        };
    });
    // A separate queue lets another tool call revoke the source while the
    // first queue is still waiting for the destination decision.
    let revoking = false;
    const revocation = scriptedPolicyApproval((uri, accessType) => ({
        uri, accessType, lifetime: PolicyLifetime.SESSION, reason: "source revoked", status: PolicyResponse.DENIED,
    }));
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    const runtime = new PolicyRuntime(agent, db, {
        resolveQueuedPolicy(...args) {
            return (revoking ? revocation : approvals).resolveQueuedPolicy(...args);
        },
    });
    const mounted = async (slot: number, test: (tree: string) => Promise<void>) => {
        prompts.length = 0;
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(slot, {cwd: "/trees/edit", policyView: view, signal: AbortSignal.timeout(15_000)},
                (_, source) => test(source + "/renames"), "edit");
        } finally {
            view.close();
        }
    };
    const rejectedMove = async (tree: string) => {
        await assert.rejects(rename(tree + from, tree + to), denied);
        assert.equal(await readFile(root + from, "utf8"), "source");
        assert.deepEqual(prompts, denyPath === root + from ? [root + from] : [root + from, root + to]);
    };
    await mkdir(root);
    try {
        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
        denyPath = root + "/blocked";
        await mounted(91, async tree => {
            await assert.rejects(mkdir(tree + "/blocked"), denied);
            await mkdir(tree + "/left");
            await mkdir(tree + "/right");
        });
        assert.deepEqual(prompts, [denyPath, root + "/left", root + "/right"]);
        assert.deepEqual((await readdir(root)).sort(), ["left", "right"]);
        await writeFile(root + from, "source");
        await writeFile(root + to, "destination");
        for (const [slot, path] of [[92, from], [93, to]] as const) {
            denyPath = root + path;
            await mounted(slot, rejectedMove);
            assert.equal(await readFile(root + to, "utf8"), "destination");
        }
        denyPath = undefined;
        beforeTarget = async () => {
            await rename(root + to, root + "/retired");
            await writeFile(root + to, "replacement");
        };
        await mounted(94, rejectedMove);
        assert.equal(await readFile(root + "/retired", "utf8"), "destination");
        assert.equal(await readFile(root + to, "utf8"), "replacement");

        // Keep the destination absent in both directories. Only the parent
        // identity changes while the write decision is outstanding.
        await rename(root + to, root + "/saved");
        beforeTarget = async () => {
            await rename(root + "/right", root + "/parked");
            await mkdir(root + "/right");
        };
        await mounted(95, rejectedMove);
        assert.deepEqual(await readdir(root + "/parked"), []);
        assert.deepEqual(await readdir(root + "/right"), []);
        beforeTarget = undefined;
        await mounted(96, async tree => {
            await rename(tree + from, tree + to);
            assert.deepEqual(prompts, [root + from, root + to]);
            assert.equal(await readFile(root + to, "utf8"), "source");
            await rename(tree + to, tree + from);
            await writeFile(tree + to, "replacement");
            await checkReplacement(tree);
            assert.deepEqual(prompts, [root + from, root + to]);
        });
        runtime.setDefaultResponse(PolicyArea.fs_write, allow);
        await mounted(97, checkOppositeMoves);
        assert.deepEqual(await readdir(root + "/left"), ["b"]);
        assert.deepEqual((await readdir(root + "/right")).sort(), ["a", "item"]);
        assert.equal(await readFile(root + "/right/a", "utf8"), "forward");
        assert.equal(await readFile(root + "/left/b", "utf8"), "reverse");
        assert.equal(await readFile(root + to, "utf8"), "source");

        await writeFile(root + from, "source");
        await writeFile(root + to, "destination");
        // Write access to both names cannot move read-denied data to another path.
        await mounted(99, async tree => {
            runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.deny);
            await assert.rejects(rename(tree + from, tree + to), denied);
            await assert.rejects(rename(tree + from, tree + "/left/other"), denied);
            runtime.setDefaultResponse(PolicyArea.fs_read, allow);
            await chmod(root + from, 0o200);
            await assert.rejects(rename(tree + from, tree + to), denied);
            await chmod(root + from, 0o600);
            assert.equal(await readFile(tree + from, "utf8"), "source");
            assert.equal(await readFile(tree + to, "utf8"), "destination");
        });
        runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
        beforeTarget = async () => {
            revoking = true;
            try {
                const result = await runtime.once(agent, root + from, PolicyAccessType.FS_WRITE);
                assert.equal(result.matchedStatus, PolicyResponse.DENIED);
            } finally {
                revoking = false;
            }
        };
        await mounted(98, async tree => {
            await rejectedMove(tree);
            await (await open(tree + to, "r+")).close();
            await assert.rejects(writeFile(tree + from, "revoked"), denied);
            assert.deepEqual(prompts, [root + from, root + to]);
        });
        assert.equal(await readFile(root + from, "utf8"), "source");
        assert.equal(await readFile(root + to, "utf8"), "destination");
        console.log("PASS mkdir, directory sync, cross-directory rename policy and contention");
    } finally {
        runtime.beginShutdown();
        await rm(root, {recursive: true, force: true});
    }
}
