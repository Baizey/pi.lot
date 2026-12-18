import assert from "node:assert/strict";
import {
    chmod, chown, link, mkdir, open, readFile, rename, rm, stat, symlink, unlink, writeFile,
} from "node:fs/promises";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";

const agent = "kernel-operation-test";
const root = "/trees/edit/operations";
const denied = {code: "EACCES"};
const unsupported = {code: /^(EACCES|EPERM|EROFS|ENOTSUP|EOPNOTSUPP)$/};

async function checkMode(tree: string, name: string, mode: number) {
    const lower = await stat(root + name);
    const upper = await stat(tree + name);
    assert.equal(lower.mode & 0o7777, mode, name);
    assert.equal(upper.mode, lower.mode);
    assert.equal(upper.ino, lower.ino);
    assert.deepEqual([upper.uid, upper.gid], [lower.uid, lower.gid]);
}

async function checkUnsupported(source: string, tree: string) {
    const rootMode = (await stat("/trees/edit")).mode & 0o7777;
    try {
        await assert.rejects(chmod(source, 0o500), unsupported);
        assert.equal((await stat("/trees/edit")).mode & 0o7777, rootMode);
    } finally {
        // Even a broken implementation must leave the fixture root usable.
        if (((await stat("/trees/edit")).mode & 0o7777) !== rootMode) await chmod("/trees/edit", rootMode);
    }
    for (const special of [0o4000, 0o2000, 0o1000]) {
        await assert.rejects(chmod(tree + "/item", special | 0o600), unsupported);
    }
    await symlink("item", root + "/symbolic");
    await assert.rejects(chmod(tree + "/symbolic", 0o400), {code: /^(EACCES|ELOOP)$/});
    await link(root + "/item", root + "/hard");
    try {
        await assert.rejects(chmod(tree + "/hard", 0o400), denied);
        await assert.rejects(chmod(tree + "/item", 0o400), denied);
    } finally {
        await unlink(root + "/hard");
    }
    await checkMode(tree, "/item", 0o644);
}

async function checkConcurrent(tree: string, prompts: string[]) {
    const change = async (name: string) => {
        for (const mode of [0o400, 0o600, 0o644]) {
            await chmod(tree + name, mode);
            await checkMode(tree, name, mode);
        }
    };
    // Each fresh pair needs two ONCE approvals on one controller. A second
    // approval must not invalidate the first file's pending chmod ticket.
    for (let i = 0; i < 8; ++i) {
        const names = ["/one-" + i, "/two-" + i];
        for (const name of names) await writeFile(root + name, "original", {mode: 0o600, flag: "wx"});
        const start = prompts.length;
        const results = await Promise.allSettled(names.map(change));
        for (const result of results) if (result.status === "rejected") throw result.reason;
        assert.deepEqual(prompts.slice(start).sort(), names.map(name => root + name));
    }
}

export async function checkOperationPolicy() {
    const {allow, deny, ask_user} = PolicyFallbackResponse;
    const prompts: string[] = [];
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(async (uri, accessType) => {
        assert.equal(accessType, PolicyAccessType.FS_WRITE);
        prompts.push(uri);
        if (uri === root + "/stale") {
            await rename(uri, root + "/retired");
            await rename(root + "/replacement", uri);
        }
        return {
            uri, accessType, lifetime: PolicyLifetime.ONCE, status: PolicyResponse.ALLOWED,
            reason: "scripted metadata approval",
        };
    }));
    await mkdir(root, {mode: 0o700});
    try {
        await mkdir(root + "/dir", {mode: 0o700});
        await writeFile(root + "/item", "unchanged", {mode: 0o400});
        await writeFile(root + "/replacement", "new", {mode: 0o400});
        await writeFile(root + "/stale", "original", {mode: 0o600});
        const {uid, gid} = await stat(root + "/item");
        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, deny);
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(101, {
                cwd: "/trees/edit", policyView: view, signal: AbortSignal.timeout(15_000),
            }, async (_, source) => {
                const tree = source + "/operations";
                const item = tree + "/item";
                await assert.rejects(chmod(item, 0o600), denied);
                await assert.rejects(chmod(tree + "/dir", 0o755), denied);
                await checkMode(tree, "/item", 0o400);
                await checkMode(tree, "/dir", 0o700);
                assert.deepEqual(prompts, []);

                const held = await open(item, "r");
                try {
                    runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
                    await chmod(item, 0o600);
                    await checkMode(tree, "/item", 0o600);
                    await held.chmod(0o644);
                    await held.chown(uid, gid);
                    await checkMode(tree, "/item", 0o644);
                    assert.deepEqual(prompts, [root + "/item"]);
                    runtime.setDefaultResponse(PolicyArea.fs_write, deny);
                    await assert.rejects(held.chmod(0o400), denied);
                    await assert.rejects(held.chown(uid, gid), denied);
                    await checkMode(tree, "/item", 0o644);
                } finally {
                    await held.close();
                }

                runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
                await assert.rejects(chmod(tree + "/stale", 0o644), denied);
                assert.deepEqual(prompts, [root + "/item", root + "/stale"]);
                await checkMode(tree, "/retired", 0o600);
                await checkMode(tree, "/stale", 0o400);
                await checkConcurrent(tree, prompts);

                runtime.setDefaultResponse(PolicyArea.fs_write, allow);
                await chmod(tree + "/dir", 0o755);
                await chown(tree + "/dir", uid, gid);
                await checkMode(tree, "/dir", 0o755);
                await checkUnsupported(source, tree);
            }, "edit");
        } finally {
            view.close();
        }
        const item = await stat(root + "/item");
        assert.deepEqual([item.uid, item.gid, item.mode & 0o7777], [uid, gid, 0o644]);
        assert.equal(await readFile(root + "/item", "utf8"), "unchanged");
        assert.equal(await readFile(root + "/retired", "utf8"), "original");
        assert.equal(await readFile(root + "/stale", "utf8"), "new");
    } finally {
        runtime.beginShutdown();
        await rm(root, {recursive: true, force: true});
    }
    await assert.rejects(stat(root), {code: "ENOENT"});
    console.log("PASS chmod policy, revocation, stale targets and concurrent operations");
}
