import assert from "node:assert/strict";
import {writeSync} from "node:fs";
import {
    chmod, link, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, unlink, writeFile,
} from "node:fs/promises";
import {
    encodeNativeFilesystemOnceSnapshotMessage, encodeNativeFilesystemPolicySnapshot,
} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {
    type Policy, PolicyAccessType, PolicyLifetime, PolicyResolutionSource, PolicyResponse,
} from "../../src/policy/types.js";
import {acquire} from "./lease.js";

const root = "/trees/policy/links";
const alias = "/file-link";
const folder = "/dir-link";
const target = "/dir/file";
const first = Buffer.from([1, 0, 254]);
const second = Buffer.from([2, 0, 253]);
const denied = {code: "EACCES"};
const unsupported = {code: /^(EACCES|ELOOP|ENOENT|ENOTDIR|EINVAL)$/};

function read(pattern: string, status = PolicyResponse.ALLOWED): Policy {
    const accessType = PolicyAccessType.FS_READ;
    return {pattern, info: {[accessType]: {accessType, status, lifetime: PolicyLifetime.SESSION, reason: "link test"}}};
}

function publisher(fd: number) {
    let revision = 0;
    const snapshot = (policies: Policy[]) => ({
        revision, layers: [{policies, resolutionSource: PolicyResolutionSource.EXISTING_USER_POLICY}],
    });
    const once = encodeNativeFilesystemOnceSnapshotMessage(snapshot([]));
    assert.equal(writeSync(fd, once), once.length);
    return (policies = [read("/")], protectedTree = root + "/private") => {
        revision++;
        const base = encodeNativeFilesystemPolicySnapshot(snapshot(policies), protectedTree);
        assert.equal(writeSync(fd, base), base.length);
    };
}

// Keep target strings and payloads out of assertion diagnostics.
async function readable(path: string, relative: string, bytes: Buffer) {
    assert.ok((await lstat(path)).isSymbolicLink());
    assert.ok(await readlink(path) === relative, "unexpected link target");
    assert.ok((await readFile(path)).equals(bytes), "unexpected file bytes");
}

async function blocked(path: string, reason: {code: string | RegExp} = denied) {
    await assert.rejects(readlink(path).then(() => undefined), reason);
    await assert.rejects(open(path, "r").then(file => file.close()), reason);
}

async function checkAuthority(tree: string, publish: ReturnType<typeof publisher>) {
    for (const [name, destination] of [[alias, target], [folder, "/dir"]]) {
        const path = tree + name;
        const linkPath = root + name;
        const targetPath = root + destination;
        publish([read(linkPath), read(targetPath)]);
        if (name === alias) {
            await readable(path, "dir/file", first);
        } else {
            assert.ok(await readlink(path) === "dir", "unexpected directory target");
            assert.ok((await readdir(path)).includes("file"));
            assert.ok((await readFile(path + "/file")).equals(first), "unexpected child bytes");
        }
        for (const endpoint of [linkPath, targetPath]) {
            publish([read("/"), read(endpoint, PolicyResponse.DENIED)]);
            await blocked(path);
            publish([read("/")], endpoint);
            await blocked(path);
            // The other endpoint is unknown. A controller miss would block
            // here because this direct lease never sends approval replies.
            publish([read(endpoint)]);
            await blocked(path);
        }
    }
    // Following an allowed directory must still respect the real child's policy.
    publish([read("/"), read(root + target, PolicyResponse.DENIED)]);
    await assert.rejects(open(tree + folder + "/file", "r").then(file => file.close()), denied);
    // The VFS walks the target spelling. A rule only under the alias would
    // be lost on that walk, so the directory hop itself must be denied.
    const aliasChild = root + folder + "/file";
    publish([read("/"), read(aliasChild, PolicyResponse.DENIED)]);
    await blocked(tree + folder);
    await assert.rejects(open(tree + folder + "/file", "r").then(file => file.close()), denied);
    publish([read("/")], aliasChild);
    await blocked(tree + folder);
}

async function checkLower(tree: string) {
    const path = tree + alias;
    await readable(path, "dir/file", first);
    // Exercise ext4's non-inline symlink storage and delayed cleanup.
    const longer = "dir/" + "entry".repeat(16);
    await writeFile(root + "/" + longer, second);
    await symlink(longer, root + "/long");
    await readable(tree + "/long", longer, second);
    for (const name of [target, "/dir"]) {
        await chmod(root + name, 0);
        try {
            await blocked(path);
            if (name === "/dir") await blocked(tree + folder);
        } finally {
            await chmod(root + name, name === "/dir" ? 0o700 : 0o600);
        }
    }
    for (const name of [target, alias]) {
        await link(root + name, root + "/duplicate");
        try {
            await blocked(path, unsupported);
        } finally {
            await unlink(root + "/duplicate");
        }
    }
    await readable(path, "dir/file", first);
    for (const value of [
        root + target, ".", "..", "./dir/file", "dir/./file", "dir/../dir/file", "dir//file", "dir/",
        "file-link", "dir-link/file", "dir/missing", "invalid",
    ]) {
        await symlink(value, root + "/invalid");
        await blocked(tree + "/invalid", unsupported);
        await unlink(root + "/invalid");
    }
}

export async function checkLinkPolicy() {
    await mkdir(root, {mode: 0o700});
    try {
        await mkdir(root + "/dir", {mode: 0o700});
        await writeFile(root + target, first, {mode: 0o600});
        await writeFile(root + "/dir/other", second, {mode: 0o600});
        await symlink("dir/file", root + alias);
        await symlink("dir", root + folder);
        const lease = acquire(101);
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            lease.disconnect();
        }, 15_000);
        try {
            const tree = lease.source + "/policy/links";
            const publish = publisher(lease.fd);
            await checkAuthority(tree, publish);
            publish();
            await checkLower(tree);
            publish([read(root + alias), read(root + target)]);
            await readable(tree + alias, "dir/file", first);
            await symlink("dir/other", root + "/replacement");
            await rename(root + "/replacement", root + alias);
            await blocked(tree + alias);
            publish([read(root + alias), read(root + "/dir/other")]);
            await readable(tree + alias, "dir/other", second);
            assert.ok(!timedOut, "symlink resolution waited for an unexpected approval");
        } finally {
            clearTimeout(timer);
            lease.release();
        }
    } finally {
        await rm(root, {recursive: true, force: true});
    }
    console.log("PASS read-only symlink policy, target checks and replacement");
}
