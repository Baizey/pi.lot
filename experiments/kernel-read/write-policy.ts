import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {constants, writeSync} from "node:fs";
import {access, chmod, link, mkdir, open, readFile, rename, rm, stat, symlink, unlink, writeFile} from "node:fs/promises";
import {constants as os} from "node:os";
import {promisify} from "node:util";
import PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {
    encodeNativeFilesystemOnceSnapshotMessage, encodeNativeFilesystemPolicySnapshot,
} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {
    PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse,
} from "../../src/policy/types.js";
import {scriptedPolicyApproval} from "../../test/fixtures/QueuedPolicyApproval.js";
import {withController} from "./controller.js";
import {acquire} from "./lease.js";

const agent = "kernel-write-test";
const root = "/trees/edit/policy";
const target = root + "/item";
const denied = {code: "EACCES"};
const stale = (error: unknown) => error instanceof Error && "errno" in error &&
    (error.errno === -os.errno.ESTALE || error.errno === -os.errno.EACCES);
const truncating = constants.O_WRONLY | constants.O_TRUNC;

// Close even an unexpectedly successful open before failing the assertion.
async function probe(path: string, flags: number, mode?: number) {
    await (await open(path, flags, mode)).close();
}

async function checkCreator(runtime: PolicyRuntime, path: string) {
    const {allow, deny} = PolicyFallbackResponse;
    const {R_OK, W_OK, O_CREAT, O_EXCL, O_RDWR} = constants;
    const flags = O_CREAT | O_EXCL | O_RDWR;
    const name = path + "-object";
    const backing = target + "-object";
    await access(path, R_OK | W_OK);
    for (const area of [PolicyArea.fs_read, PolicyArea.fs_write]) {
        runtime.setDefaultResponse(area, deny);
        await access(path, area === PolicyArea.fs_read ? W_OK : R_OK);
        await assert.rejects(access(path, R_OK | W_OK), denied);
        await assert.rejects(probe(name, flags, 0o444), denied);
        await assert.rejects(stat(backing), {code: "ENOENT"});
        runtime.setDefaultResponse(area, allow);
    }
    const file = await open(name, flags, 0o444);
    try {
        assert.equal((await stat(backing)).mode & 0o777, 0o444);
        await access(name, R_OK);
        await assert.rejects(access(name, W_OK), denied);
        assert.equal((await file.write("ok", 0)).bytesWritten, 2);
        for (const area of [PolicyArea.fs_read, PolicyArea.fs_write]) {
            runtime.setDefaultResponse(area, deny);
            await assert.rejects(file.write("bad", 0), denied);
            await assert.rejects(file.sync(), denied);
            runtime.setDefaultResponse(area, allow);
        }
        assert.equal((await file.write("!", 2)).bytesWritten, 1);
        await link(backing, backing + "-alias");
        await assert.rejects(file.write("bad", 0), stale);
        await unlink(backing + "-alias");
        await chmod(backing, 0o400);
        await assert.rejects(file.write("bad", 0), denied);
        await chmod(backing, 0o444);
        await rename(backing, backing + "-moved");
        await writeFile(backing, "other", {mode: 0o444});
        await assert.rejects(file.write("bad", 0), stale);
        assert.equal(await readFile(backing + "-moved", "utf8"), "ok!");
        assert.equal(await readFile(backing, "utf8"), "other");
    } finally {
        await file.close();
    }
    // FMODE_CREATED on a normally writable file conveys no special rights.
    const ordinary = await open(name + "-normal", flags, 0o600);
    try {
        await chmod(backing + "-normal", 0o444);
        await assert.rejects(ordinary.write("bad", 0), denied);
        assert.equal((await stat(backing + "-normal")).size, 0);
    } finally {
        await ordinary.close();
    }
    console.log("PASS exclusive read-only creation, revocation and handle isolation");
}

async function checkProtection(runtime: PolicyRuntime) {
    const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
    try {
        const lease = acquire(64, "edit");
        try {
            const path = lease.source + "/policy/item";
            const base = view.baseSnapshot();
            const protect = (tree: string, revision: number) => {
                const frame = encodeNativeFilesystemPolicySnapshot({...base, revision}, tree);
                assert.equal(writeSync(lease.fd, frame), frame.length);
            };
            protect(target, 1);
            const once = encodeNativeFilesystemOnceSnapshotMessage(view.onceSnapshot());
            assert.equal(writeSync(lease.fd, once), once.length);
            await assert.rejects(access(path, constants.R_OK | constants.W_OK), denied);
            await assert.rejects(probe(path, truncating), denied);
            await probe(path + "-other", constants.O_WRONLY);
            await assert.rejects(unlink(path), denied);
            await assert.rejects(rename(path, path + "-other"), denied);
            await assert.rejects(rename(path + "-other", path), denied);
            assert.equal(await readFile(target + "-other", "utf8"), "sibling");
            // An ancestor of a configured, as-yet absent store is read-only.
            protect(target + "/private", 2);
            await assert.rejects(probe(path, truncating), denied);
            assert.equal(await readFile(path, "utf8"), "new");
        } finally {
            lease.release();
        }
    } finally {
        view.close();
    }
}

export async function checkWritePolicy() {
    const {allow, deny, ask_user} = PolicyFallbackResponse;
    const cancel = new AbortController();
    let prompts = 0;
    const db = {initializeSchema() {}, loadPolicies: () => [], upsertPolicies() {}, deletePolicy() {}};
    const runtime = new PolicyRuntime(agent, db, scriptedPolicyApproval(async (uri, accessType) => {
        assert.equal(accessType, PolicyAccessType.FS_WRITE);
        assert.equal(uri, target);
        prompts++;
        if (prompts === 4) {
            cancel.abort();
            throw new Error("Write cancelled");
        }
        if (prompts === 3) {
            await rename(target, root + "/old");
            await rename(root + "/replacement", target);
        }
        return {
            uri, accessType, lifetime: PolicyLifetime.ONCE, reason: "scripted write",
            status: prompts === 2 ? PolicyResponse.DENIED : PolicyResponse.ALLOWED,
        };
    }));
    const mounted = async (slot: number, test: (path: string) => Promise<void>) => {
        const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await withController(slot, {cwd: "/trees/edit", policyView: view, signal: AbortSignal.timeout(15_000)},
                (_, source) => test(source + "/policy/item"), "edit");
        } finally {
            view.close();
        }
    };
    await mkdir(root);
    try {
        await writeFile(target, "old");
        await writeFile(target + "-other", "sibling");
        await writeFile(root + "/replacement", "new");
        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        runtime.setDefaultResponse(PolicyArea.fs_mmap_paths, allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, deny);
        await mounted(60, async path => {
            assert.equal(await readFile(path, "utf8"), "old");
            for (const flags of [truncating, constants.O_RDWR, constants.O_RDONLY | constants.O_TRUNC]) {
                await assert.rejects(probe(path, flags), denied);
            }
            assert.equal(await readFile(target, "utf8"), "old");
            await assert.rejects(probe(path + "-missing", constants.O_CREAT | constants.O_WRONLY), denied);
            await promisify(execFile)("/write-checks", ["--denied", path + "-missing"], {timeout: 10_000});
            await assert.rejects(readFile(target + "-missing"), {code: "ENOENT"});
        });

        runtime.setDefaultResponse(PolicyArea.fs_read, deny);
        runtime.setDefaultResponse(PolicyArea.fs_mmap_paths, deny);
        runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
        await mounted(61, async path => {
            const file = await open(path, "r+");
            try {
                await assert.rejects(file.read(Buffer.alloc(1), 0, 1, 0), denied);
                assert.equal((await file.write("A", 0)).bytesWritten, 1);
                await chmod(target, 0o400);
                await assert.rejects(file.write("B", 1), denied);
                await chmod(target, 0o600);
                assert.equal((await file.write("B", 1)).bytesWritten, 1);
                assert.equal(prompts, 1);
                runtime.setDefaultResponse(PolicyArea.fs_write, deny);
                await assert.rejects(file.write("C", 2), denied);
                await assert.rejects(file.truncate(0), denied);
            } finally {
                await file.close();
            }
        });
        runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
        await mounted(62, path => assert.rejects(probe(path, truncating), denied));
        assert.equal(prompts, 2);
        assert.equal(await readFile(target, "utf8"), "ABd");
        // Returning ESTALE here lets the VFS retry the open on the replacement.
        await mounted(63, path => assert.rejects(probe(path, truncating), denied));
        assert.equal(prompts, 3);
        assert.equal(await readFile(root + "/old", "utf8"), "ABd");
        assert.equal(await readFile(target, "utf8"), "new");

        const pending = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        try {
            await assert.rejects(withController(68, {
                cwd: "/trees/edit", policyView: pending, signal: cancel.signal,
            }, async (_, source) => {
                await assert.rejects(probe(source + "/policy/item", truncating), denied);
            }, "edit"), {name: "AbortError"});
            assert.ok(cancel.signal.aborted);
            assert.equal(prompts, 4);
            assert.equal(await readFile(target, "utf8"), "new");
        } finally {
            pending.close();
        }

        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        runtime.setDefaultResponse(PolicyArea.fs_write, allow);
        await mounted(69, path => checkCreator(runtime, path));
        await checkProtection(runtime);
        runtime.setDefaultResponse(PolicyArea.fs_read, deny);
        await mounted(66, async path => {
            await assert.rejects(probe(path + "-missing", constants.O_CREAT | constants.O_RDONLY), denied);
            await promisify(execFile)("/write-checks", ["--denied", path + "-missing"], {timeout: 10_000});
            await assert.rejects(readFile(target + "-missing"), {code: "ENOENT"});
        });
        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        await mounted(67, async path => {
            const held = await open(path, "r+");
            try {
                await rename(path, path + "-moved");
                await rename(target + "-moved", target);
                await assert.rejects(readFile(path + "-moved"), {code: "ENOENT"});
                await assert.rejects(held.write("X", 0), stale);
                assert.equal(await readFile(path, "utf8"), "new");
            } finally {
                await held.close();
            }
        });
        await mounted(65, async path => {
            await symlink("item", target + "-link");
            await assert.rejects(probe(path + "-link", truncating), {code: /^(EACCES|ELOOP)$/});
            const file = await open(path, "r+");
            try {
                await link(target, target + "-hard");
                await assert.rejects(file.write("X", 0), stale);
                await assert.rejects(probe(path + "-hard", truncating), denied);
                await unlink(target + "-hard");
                await rename(target, root + "/retired");
                await rename(target + "-other", target);
                await assert.rejects(file.write("X", 0), stale);
                assert.equal(await readFile(path, "utf8"), "sibling");
            } finally {
                await file.close();
            }
        });
        assert.equal(await readFile(root + "/retired", "utf8"), "new");
        console.log("PASS independent write policy, ONCE, revocation, protected paths and stale targets");
    } finally {
        runtime.beginShutdown();
        await rm(root, {recursive: true, force: true});
    }
}
