import assert from "node:assert/strict";
import {closeSync, fstatSync, openSync, readFileSync, readSync, writeSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {
    decodeNativeFilesystemControlFrames,
    decodeNativeFilesystemPolicyMiss,
    encodeNativeFilesystemResolutionMessage,
    encodeNativeFilesystemOnceSnapshotMessage,
    encodeNativeFilesystemPolicySnapshot,
    NativeFilesystemDecision, NativeFilesystemRequestMessage,
} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import {
    type Policy, PolicyAccessType, PolicyLifetime, PolicyResolutionSource, PolicyResponse,
} from "../../src/policy/types.js";

const root = "/trees/policy";
const protectedTree = root + "/private";
const view = (fd: number, name: string) => `/mnt/pilot-${fd - 100}/policy/${name}`;
const allow = PolicyResponse.ALLOWED;
const deny = PolicyResponse.DENIED;

function rule(pattern: string, status: PolicyResponse): Policy {
    const accessType = PolicyAccessType.FS_READ;
    return {pattern, info: {[accessType]: {accessType, status, lifetime: PolicyLifetime.SESSION, reason: "wire test"}}};
}

// The open happens on a separate libuv thread. Deliver an ALLOW with no
// matching grant, then race a later ALLOW against a new deny snapshot.
export async function checkLateApproval(): Promise<void> {
    const fd = 117;
    try {
        publish(fd, encodeNativeFilesystemPolicySnapshot(snapshot(0), protectedTree));
        publish(fd, encodeNativeFilesystemOnceSnapshotMessage(snapshot(0)));
        for (const revoke of [false, true]) {
            const pending = assert.rejects(readFile(view(fd, "plain")), {code: "EACCES"});
            const buf = Buffer.alloc(40 + 4096);
            const size = readSync(fd, buf, 0, buf.length, null);
            const {frames, remainder} = decodeNativeFilesystemControlFrames(buf.subarray(0, size));
            assert.equal(remainder.length, 0);
            assert.equal(frames.length, 1);
            assert.equal(frames[0].type, NativeFilesystemRequestMessage.MISS);
            const miss = decodeNativeFilesystemPolicyMiss(frames[0].payload);
            assert.equal(miss.path, root + "/plain");
            const response = encodeNativeFilesystemResolutionMessage(
                miss.requestId, 0, 0, NativeFilesystemDecision.ALLOW,
            );
            if (revoke) {
                publish(fd, encodeNativeFilesystemPolicySnapshot(snapshot(1, [rule("/", deny)]), protectedTree));
                assert.throws(() => publish(fd, response), {code: "EPROTO"});
            } else {
                publish(fd, response);
            }
            await pending;
        }
    } finally {
        closeSync(fd);
    }
}

function snapshot(revision: number, ...layers: Policy[][]) {
    const resolutionSource = PolicyResolutionSource.EXISTING_USER_POLICY;
    return {revision, layers: layers.map((policies) => ({policies, resolutionSource}))};
}

function publish(fd: number, bytes: Buffer): void {
    assert.equal(writeSync(fd, bytes), bytes.length);
}

function readable(fd: number, name: string): void {
    assert.equal(readFileSync(view(fd, name), "utf8"), "ok");
}

function denied(fd: number, name: string): void {
    assert.throws(() => readFileSync(view(fd, name)), {code: "EACCES"});
}

function invalidateOpenFile(fd: number, name: string, invalidate: () => void): void {
    const file = openSync(view(fd, name), "r");
    try {
        const read = () => readSync(file, Buffer.alloc(2), 0, 2, 0);
        assert.equal(read(), 2);
        invalidate();
        assert.throws(read, {code: "EACCES"});
        denied(fd, name);
    } finally {
        closeSync(file);
    }
}

// Each inherited controller owns one independent view of the same backing tree.
export function checkWire(): void {
    assert.equal(process.getuid?.(), 1000);
    const controllers = [100, 101, 102, 103, 104];
    const active = new Set(controllers);
    try {
        const base = encodeNativeFilesystemPolicySnapshot(snapshot(1,
            [rule("/", allow), rule(root + "/more", deny), rule(protectedTree + "/token", allow)],
            [rule(root + "/more/file", allow)],
        ), protectedTree);
        const once = encodeNativeFilesystemOnceSnapshotMessage(snapshot(1, [rule("/", allow)]));
        denied(100, "plain");
        publish(100, base);
        denied(100, "plain");
        publish(100, once);
        const retransmission = Buffer.from(base);
        retransmission.writeUInt16LE(0xffff, 20 + 6); // Reserved rule bytes carry no authority.
        publish(100, retransmission);
        publish(100, once);
        readable(100, "plain");
        denied(100, "private/token"); // Protection overrides the explicit allow.
        denied(100, "more/file"); // First matching layer wins over later layers and ONCE.

        publish(101, encodeNativeFilesystemPolicySnapshot(snapshot(0,
            [rule(root + "/plain", deny), rule(root + "/plain", allow), rule(root + "/sib", deny)],
            [rule(root + "/more", allow)],
        ), protectedTree));
        publish(101, once);
        denied(101, "plain"); // Equal length, first rule wins.
        readable(101, "sibling"); // Component boundary, granted only by ONCE.
        readable(101, "more/file");
        invalidateOpenFile(100, "plain", () => {
            publish(100, encodeNativeFilesystemPolicySnapshot(snapshot(2, [rule("/", deny)]), protectedTree));
        });
        invalidateOpenFile(101, "sibling", () => {
            closeSync(101);
            active.delete(101);
        });

        const invalid = [
            encodeNativeFilesystemOnceSnapshotMessage(snapshot(0, [])), // Rollback.
            encodeNativeFilesystemPolicySnapshot(snapshot(1, [rule("/", deny)]), protectedTree), // Conflict.
            encodeNativeFilesystemPolicySnapshot(snapshot(2, [rule("/", allow)])), // Missing protection.
        ];
        const newer = encodeNativeFilesystemPolicySnapshot(snapshot(3, [rule("/", allow)]), protectedTree);
        for (const [index, bad] of invalid.entries()) {
            const fd = 102 + index;
            publish(fd, base);
            publish(fd, once);
            readable(fd, "plain");
            assert.throws(() => writeSync(fd, bad), {code: /^(EINVAL|EPROTO)$/});
            denied(fd, "plain");
            assert.throws(() => writeSync(fd, newer));
            denied(fd, "plain");
        }
    } finally {
        for (const fd of active) closeSync(fd);
    }
    for (const fd of controllers) assert.throws(() => fstatSync(fd), {code: "EBADF"});
}
