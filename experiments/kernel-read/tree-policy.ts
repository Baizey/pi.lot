import assert from "node:assert/strict";
import {writeSync} from "node:fs";
import {chmod, mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile} from "node:fs/promises";
import {constants as os} from "node:os";
import {
    encodeNativeFilesystemOnceSnapshotMessage, encodeNativeFilesystemPolicySnapshot,
} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {
    type Policy, PolicyAccessType, PolicyLifetime, PolicyResolutionSource, PolicyResponse,
} from "../../src/policy/types.js";
import {acquire} from "./lease.js";

const root = "/trees/edit/directory-moves";
const from = "/left/tree";
const to = "/right/tree";
const child = "/nested/item";
const {FS_READ, FS_WRITE, FS_MMAP} = PolicyAccessType;
const {ALLOWED, DENIED} = PolicyResponse;
const denied = {code: "EACCES"};
const stale = (error: unknown) => error instanceof Error && "errno" in error &&
    (error.errno === -os.errno.ESTALE || error.errno === -os.errno.EACCES);

function rule(pattern: string, accessType: PolicyAccessType, status: PolicyResponse,
              lifetime = PolicyLifetime.SESSION): Policy {
    return {pattern, info: {[accessType]: {accessType, status, lifetime, reason: "tree test"}}};
}

function publisher(fd: number) {
    let revision = 0;
    const snapshot = (policies: Policy[]) => ({
        revision, layers: [{policies, resolutionSource: PolicyResolutionSource.EXISTING_USER_POLICY}],
    });
    const defaults = [rule("/", FS_READ, ALLOWED), rule("/", FS_WRITE, ALLOWED), rule("/", FS_MMAP, DENIED)];
    return (base: Policy[] = [], once: Policy[] = [], protectedTree = root + from + "-other/private") => {
        revision++;
        const baseFrame = encodeNativeFilesystemPolicySnapshot(snapshot([...defaults, ...base]), protectedTree);
        const onceFrame = encodeNativeFilesystemOnceSnapshotMessage(snapshot(once));
        assert.equal(writeSync(fd, baseFrame), baseFrame.length);
        assert.equal(writeSync(fd, onceFrame), onceFrame.length);
    };
}

async function checkRestrictions(tree: string, publish: ReturnType<typeof publisher>) {
    const blocked = async (label: string) => {
        await assert.rejects(rename(tree + from, tree + to), denied, label);
        assert.equal(await readFile(root + from + child, "utf8"), "original", label);
        await assert.rejects(stat(root + to), {code: "ENOENT"}, label);
    };
    for (const endpoint of [root + from, root + to]) {
        publish([], [], endpoint + child);
        await blocked("protected descendant of " + endpoint);
        for (const access of [FS_READ, FS_WRITE, FS_MMAP]) {
            // Both names require read and write authority. Mmap must agree.
            publish([rule(endpoint, access, access === FS_MMAP ? ALLOWED : DENIED)]);
            await blocked(access + " on " + endpoint);
            for (const status of [ALLOWED, DENIED]) {
                publish([rule(endpoint + child, access, status)]);
                await blocked(status + " " + access + " beneath " + endpoint);
            }
            // Even a shadowed ONCE rule for a future child breaks uniformity.
            publish([], [rule(endpoint + "/future/file", access, DENIED, PolicyLifetime.ONCE)]);
            await blocked("ONCE " + access + " beneath " + endpoint);
        }
    }
}

async function checkMetadata(tree: string, publish: ReturnType<typeof publisher>) {
    const path = tree + from;
    publish();
    await utimes(path, 1_600_000_000.125, 1_600_000_001.625);
    const initial = await stat(root + from, {bigint: true});
    assert.equal(initial.atimeNs, 1_600_000_000_125_000_000n);
    assert.equal(initial.mtimeNs, 1_600_000_001_625_000_000n);
    assert.equal((await stat(path, {bigint: true})).mtimeNs, initial.mtimeNs);
    await assert.rejects(chmod(path, 0o777), {code: /^(EACCES|EPERM|EROFS|ENOTSUP|EOPNOTSUPP)$/});
    publish([rule(root + from, FS_WRITE, DENIED)]);
    await assert.rejects(utimes(path, 1, 2), denied);
    const after = await stat(root + from, {bigint: true});
    assert.equal(after.atimeNs, initial.atimeNs);
    assert.equal(after.mtimeNs, initial.mtimeNs);
    assert.equal(after.mode, initial.mode);
}

async function checkMoves(tree: string) {
    const existing = "/right/empty";
    const original = await stat(root + from);
    const empty = await open(tree + existing, "r");
    try {
        await assert.rejects(rename(tree + existing, tree + from), {code: /^(EEXIST|ENOTEMPTY)$/});
        assert.deepEqual(await readdir(root + existing), []);
        await rename(tree + from, tree + existing);
        assert.equal((await stat(root + existing)).ino, original.ino);
        await assert.rejects(empty.sync(), stale);
        await rename(tree + existing, tree + from);
        await assert.rejects(empty.sync(), stale);
    } finally {
        await empty.close();
    }
    const dir = await open(tree + from, "r");
    try {
        const file = await open(tree + from + child, "r+");
        try {
            await dir.sync();
            assert.equal((await file.read(Buffer.alloc(1), 0, 1, 0)).bytesRead, 1);
            const staged = "/left/staged";
            await rename(tree + from, tree + staged);
            await assert.rejects(stat(tree + from), {code: "ENOENT"});
            await assert.rejects(dir.sync(), stale);
            await assert.rejects(file.write("X", 0), stale);
            assert.equal(await readFile(tree + staged + child, "utf8"), "original");
            await rename(tree + staged, tree + to);
            const moved = await stat(tree + to);
            assert.equal(moved.ino, original.ino);
            assert.equal(moved.mode, original.mode);
            assert.equal(moved.mtimeMs, original.mtimeMs);
            for (const parent of ["/left", "/right"]) {
                assert.equal((await stat(tree + parent)).nlink, (await stat(root + parent)).nlink);
            }
            await writeFile(tree + to + child, "updated");
            await rename(tree + to, tree + from);
            // Restoring both the name and inode must not revive old handles.
            await assert.rejects(dir.sync(), stale);
            await assert.rejects(file.read(Buffer.alloc(1), 0, 1, 0), stale);
            await assert.rejects(file.write("Y", 0), stale);
            assert.equal(await readFile(tree + from + child, "utf8"), "updated");
        } finally {
            await file.close();
        }
    } finally {
        await dir.close();
    }
}

export async function checkTreePolicy() {
    await mkdir(root);
    try {
        await mkdir(root + from + "/nested", {recursive: true, mode: 0o700});
        await mkdir(root + "/right/empty", {recursive: true});
        await writeFile(root + from + child, "original");
        const lease = acquire(100, "edit");
        // All accesses are covered. Unblock an unexpected policy miss on failure.
        const timer = setTimeout(lease.disconnect, 15_000);
        try {
            const tree = lease.source + "/directory-moves";
            const publish = publisher(lease.fd);
            await checkRestrictions(tree, publish);
            await checkMetadata(tree, publish);
            // Similar prefixes outside the moved subtrees must not interfere.
            publish([rule(root + to + "-other/item", FS_WRITE, DENIED)]);
            await checkMoves(tree);
        } finally {
            clearTimeout(timer);
            lease.release();
        }
        assert.deepEqual(await readdir(root + "/left"), ["tree"]);
        assert.deepEqual(await readdir(root + "/right"), []);
        assert.equal(await readFile(root + from + child, "utf8"), "updated");
    } finally {
        await rm(root, {recursive: true, force: true});
    }
    console.log("PASS directory moves, subtree policy, stale handles and metadata");
}
