import assert from "node:assert/strict";
import {chmodSync, mkdirSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync} from "node:fs";
import {chmod, rename, unlink} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {
    encodeNativeFilesystemOnceSnapshotMessage, encodeNativeFilesystemPolicySnapshot,
} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {
    type Policy, PolicyAccessType, PolicyLifetime, PolicyResolutionSource, PolicyResponse,
} from "../../src/policy/types.js";
import {acquire, descriptors, transport} from "./lease.js";

const root = "/trees/edit/tickets";
const stop = Buffer.from([3, 0, 0, 0, 0, 0, 0, 0]);
const cases = [
    "claim", "revoke", "once", "replace", "stop", "disconnect", "forge", "parallel", "late", "lost",
] as const;
const claimOnly = 1, reportCancelled = 2;
const mode = (path: string) => statSync(path).mode & 0o7777;

function snapshot(revision: number, write: PolicyResponse) {
    const {FS_READ, FS_WRITE, FS_MMAP} = PolicyAccessType;
    const rule = (accessType: PolicyAccessType, status: PolicyResponse): Policy => ({
        pattern: "/", info: {[accessType]: {accessType, status, lifetime: PolicyLifetime.SESSION, reason: "ticket test"}},
    });
    const policies = [rule(FS_READ, PolicyResponse.ALLOWED), rule(FS_WRITE, write), rule(FS_MMAP, PolicyResponse.DENIED)];
    const resolutionSource = PolicyResolutionSource.EXISTING_USER_POLICY;
    return encodeNativeFilesystemPolicySnapshot({revision, layers: [{policies, resolutionSource}]}, root + "/private");
}

function publish(fd: number, frame: Buffer) {
    assert.equal(writeSync(fd, frame), frame.length);
}

// The only libuv filesystem job in flight is chmod. The controller is
// nonblocking so even a missing event leaves the deadline able to fire.
async function receive(fd: number, signal: AbortSignal) {
    const event = Buffer.alloc(24);
    for (;;) {
        signal.throwIfAborted();
        try {
            assert.equal(readSync(fd, event, 0, event.length, null), event.length);
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
            await delay(2, undefined, {signal});
        }
    }
    assert.equal(event.readUInt32LE(0), 3);
    assert.equal(event.readUInt32LE(4), 16);
    assert.ok(event.readBigUInt64LE(8) > 0n);
    assert.equal(event.readUInt32LE(16), 1);
    assert.equal(event.readUInt32LE(20), 0o600);
    return event;
}

// No name reservation may be held while the first controller is stalled.
async function otherWorker(signal: AbortSignal) {
    const lease = acquire(103, "edit");
    const file = lease.source + "/tickets/other";
    let pending: Promise<unknown> | undefined;
    try {
        writeFileSync(root + "/other", "sibling", {flag: "wx", mode: 0o400});
        transport.enable(lease.fd);
        publish(lease.fd, snapshot(1, PolicyResponse.ALLOWED));
        publish(lease.fd, encodeNativeFilesystemOnceSnapshotMessage({revision: 0, layers: []}));
        pending = chmod(file, 0o600).catch(error => error);
        assert.ok(transport.service(lease.fd, await receive(lease.fd, signal)));
        assert.equal(await pending, undefined);
        assert.equal(mode(root + "/other"), 0o600);
        await rename(file, file + "-moved");
        await unlink(file + "-moved");
    } finally {
        lease.disconnect();
        await pending;
        lease.release();
    }
}

async function checkReservation(name: string, release: () => void) {
    const lease = acquire(103, "edit");
    const file = lease.source + "/tickets/" + name;
    try {
        publish(lease.fd, snapshot(1, PolicyResponse.ALLOWED));
        publish(lease.fd, encodeNativeFilesystemOnceSnapshotMessage({revision: 0, layers: []}));
        // The worker has returned. A delayed broker may still hold the pin.
        await assert.rejects(rename(file, file + "-moved"), {code: "EBUSY"});
        release();
        await rename(file, file + "-moved");
        await rename(file + "-moved", file);
    } finally {
        lease.release();
    }
}

async function checkTicket(test: typeof cases[number]) {
    const file = root + "/" + test;
    writeFileSync(file, "original", {flag: "wx"});
    chmodSync(file, 0o640);
    const lease = acquire(102, "edit");
    const {fd} = lease;
    const signal = AbortSignal.timeout(10_000);
    signal.addEventListener("abort", lease.disconnect, {once: true});
    let pending: Promise<NodeJS.ErrnoException | undefined> | undefined;
    try {
        transport.enable(fd);
        publish(fd, snapshot(1, PolicyResponse.ALLOWED));
        publish(fd, encodeNativeFilesystemOnceSnapshotMessage({revision: 0, layers: []}));
        // Observe rejections immediately, including failures before event delivery.
        pending = chmod(lease.source + "/tickets/" + test, 0o600).then(
            () => undefined, (error: NodeJS.ErrnoException) => error,
        );
        const event = await receive(fd, signal);
        assert.equal(mode(file), 0o640);
        if (test === "late" || test === "lost") {
            assert.ok(transport.service(fd, event, claimOnly));
            publish(fd, stop);
            assert.equal((await pending)?.code, "EIO");
            await checkReservation(test, () => {
                if (test === "lost") lease.disconnect();
                else assert.ok(transport.service(fd, event, reportCancelled));
            });
        } else if (test === "parallel") {
            await otherWorker(signal);
            assert.ok(transport.service(fd, event));
            assert.equal(await pending, undefined);
            assert.equal(mode(file), 0o600);
            return;
        } else if (test === "disconnect") {
            lease.disconnect();
            assert.equal((await pending)?.code, "EACCES");
        } else if (test === "claim") {
            assert.equal(transport.service(fd, event), true);
            assert.equal(await pending, undefined);
            assert.equal(mode(file), 0o600);
            // Make an accidental replay visible even though chmod is idempotent.
            chmodSync(file, 0o640);
            assert.throws(() => transport.service(fd, event));
        } else if (test === "stop") {
            publish(fd, stop);
            assert.equal((await pending)?.code, "EACCES");
            signal.throwIfAborted();
            assert.throws(() => transport.service(fd, event));
        } else {
            if (test === "forge") {
                event.writeUInt32LE(0o644, 20);
                assert.throws(() => transport.service(fd, event));
            } else {
                if (test === "revoke") {
                    publish(fd, snapshot(2, PolicyResponse.DENIED));
                } else if (test === "once") {
                    publish(fd, encodeNativeFilesystemOnceSnapshotMessage({revision: 1, layers: []}));
                } else {
                    renameSync(file, file + "-old");
                    writeFileSync(file, "replacement", {flag: "wx"});
                    chmodSync(file, 0o640);
                }
                assert.equal(transport.service(fd, event), false);
            }
            assert.equal((await pending)?.code, "EACCES");
        }
        signal.throwIfAborted();
        if (test === "claim" || test === "forge" || test === "stop") {
            assert.throws(() => publish(fd, stop), {code: "EPIPE"});
        }
        assert.equal(mode(file), 0o640);
        if (test === "replace") assert.equal(mode(file + "-old"), 0o640);
    } finally {
        signal.removeEventListener("abort", lease.disconnect);
        lease.disconnect();
        await pending;
        lease.release();
    }
}

export async function checkOperationWire() {
    mkdirSync(root, {mode: 0o700});
    try {
        const before = descriptors();
        const reader = acquire(102);
        try {
            assert.throws(() => transport.enable(reader.fd));
            assert.throws(() => publish(reader.fd, stop), {code: "EPIPE"});
        } finally {
            reader.release();
        }
        const editor = acquire(102, "edit");
        try {
            transport.enable(editor.fd);
            publish(editor.fd, snapshot(1, PolicyResponse.ALLOWED));
            publish(editor.fd, encodeNativeFilesystemOnceSnapshotMessage({revision: 0, layers: []}));
            // The protected store is a child of the target directory.
            await assert.rejects(chmod(editor.source + "/tickets", 0o755), {code: "EACCES"});
            assert.equal(mode(root), 0o700);
        } finally {
            editor.release();
        }
        assert.deepEqual(descriptors(), before);
        for (const test of cases) {
            await checkTicket(test);
            assert.deepEqual(descriptors(), before, test);
        }
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
    console.log("PASS broker tickets, revocation, replacement and cancellation");
}
