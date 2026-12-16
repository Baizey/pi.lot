import assert from "node:assert/strict";
import {
    chmod, lstat, mkdir, readFile, readdir, readlink, rename, rm, rmdir, symlink, writeFile,
} from "node:fs/promises";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";

const agent = "kernel-removal-test";
const root = "/trees/edit/removal-policy";
const denied = {code: "EACCES"};
const missing = {code: "ENOENT"};

async function identity(name: string) {
    const st = await lstat(root + name);
    assert.ok(st.isDirectory(), name);
    return [st.dev, st.ino];
}

async function checkErrors(tree: string) {
    await assert.rejects(rmdir(tree + "/missing"), missing);
    await mkdir(root + "/full");
    await writeFile(root + "/full/file", "unchanged");
    const full = await identity("/full");
    await assert.rejects(rmdir(tree + "/full"), {code: "ENOTEMPTY"});
    assert.deepEqual(await identity("/full"), full);
    assert.equal(await readFile(root + "/full/file", "utf8"), "unchanged");

    await mkdir(root + "/empty");
    const empty = await identity("/empty");
    await symlink("empty", root + "/alias");
    await assert.rejects(rmdir(tree + "/alias"), {code: /^(EACCES|ELOOP|ENOTDIR)$/});
    assert.equal(await readlink(root + "/alias"), "empty");
    assert.deepEqual(await identity("/empty"), empty);

    await mkdir(root + "/locked/child", {recursive: true, mode: 0o700});
    const child = await identity("/locked/child");
    await chmod(root + "/locked", 0o500);
    try {
        await assert.rejects(rmdir(tree + "/locked/child"), denied);
        assert.deepEqual(await identity("/locked/child"), child);
    } finally {
        await chmod(root + "/locked", 0o700);
    }
    await rmdir(tree + "/locked/child");
    await rmdir(tree + "/locked");
    await assert.rejects(lstat(root + "/locked"), missing);
}

export async function checkRemovalPolicy() {
    const {allow, deny, ask_user} = PolicyFallbackResponse;
    const prompts: string[] = [];
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(async (uri, accessType) => {
        assert.equal(accessType, PolicyAccessType.FS_WRITE);
        prompts.push(uri);
        if (uri === root + "/target") {
            await rename(uri, root + "/old-target");
            await rename(root + "/next-target", uri);
        } else if (uri === root + "/parent/child") {
            // Same absolute key and child inode, different parent. Only touch
            // the backing tree while the upper VFS waits for the decision.
            await rename(root + "/parent", root + "/old-parent");
            await rename(root + "/next-parent", root + "/parent");
            await rename(root + "/old-parent/child", uri);
        }
        return {
            uri, accessType, lifetime: PolicyLifetime.ONCE, reason: "scripted directory removal",
            status: uri === root + "/blocked" ? PolicyResponse.DENIED : PolicyResponse.ALLOWED,
        };
    }));
    await mkdir(root, {mode: 0o700});
    try {
        for (const name of ["/once", "/blocked", "/target", "/next-target", "/parent/child", "/next-parent"]) {
            await mkdir(root + name, {recursive: true, mode: 0o700});
        }
        const once = await identity("/once");
        const blocked = await identity("/blocked");
        const target = await identity("/target");
        const nextTarget = await identity("/next-target");
        const parent = await identity("/parent");
        const nextParent = await identity("/next-parent");
        const child = await identity("/parent/child");

        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, deny);
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(104, {
                cwd: "/trees/edit", policyView: view, signal: AbortSignal.timeout(15_000),
            }, async (_, source) => {
                const tree = source + "/removal-policy";
                await assert.rejects(rmdir(tree + "/once"), denied);
                assert.deepEqual(await identity("/once"), once);
                assert.deepEqual(prompts, []);

                runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
                await assert.rejects(rmdir(tree + "/blocked"), denied);
                assert.deepEqual(await identity("/blocked"), blocked);
                await rmdir(tree + "/once");
                await assert.rejects(lstat(root + "/once"), missing);
                await assert.rejects(rmdir(tree + "/target"), denied);
                assert.deepEqual(await identity("/old-target"), target);
                assert.deepEqual(await identity("/target"), nextTarget);
                await assert.rejects(rmdir(tree + "/parent/child"), denied);
                assert.deepEqual(await identity("/old-parent"), parent);
                assert.deepEqual(await identity("/parent"), nextParent);
                assert.deepEqual(await identity("/parent/child"), child);
                assert.deepEqual(await readdir(root + "/old-parent"), []);
                assert.deepEqual(prompts, [root + "/blocked", root + "/once", root + "/target", root + "/parent/child"]);

                runtime.setDefaultResponse(PolicyArea.fs_write, allow);
                await checkErrors(tree);
                await mkdir(root + "/write-only");
                runtime.setDefaultResponse(PolicyArea.fs_read, deny);
                await assert.rejects(readdir(tree + "/write-only"), denied);
                await rmdir(tree + "/write-only");
                await assert.rejects(lstat(root + "/write-only"), missing);
            }, "edit");
        } finally {
            view.close();
        }
        assert.deepEqual((await readdir(root)).sort(),
            ["alias", "blocked", "empty", "full", "old-parent", "old-target", "parent", "target"]);
    } finally {
        runtime.beginShutdown();
        await rm(root, {recursive: true, force: true});
    }
    await assert.rejects(lstat(root), missing);
}
