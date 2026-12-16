import assert from "node:assert/strict";
import {closeSync, openSync, readFileSync, readSync, writeSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {NativeFilesystemPolicyBase} from "../../src/policy/path/native/NativeFilesystemPolicyView.js";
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
import {acquire} from "./lease.js";

const root = "/trees/policy";
const protectedTree = root + "/private";
const view = (fd: number, name: string) => `/mnt/pilot-${fd - 100}/policy/${name}`;
const allow = PolicyResponse.ALLOWED;
const deny = PolicyResponse.DENIED;

function rule(pattern: string, status: PolicyResponse, accessType = PolicyAccessType.FS_READ): Policy {
    return {pattern, info: {[accessType]: {accessType, status, lifetime: PolicyLifetime.SESSION, reason: "wire test"}}};
}

// The open happens on a separate libuv thread. Deliver an ALLOW with no
// matching grant, then race a later ALLOW against a new deny snapshot.
export async function checkLateApproval(): Promise<void> {
    const lease = acquire(17);
    const {fd} = lease;
    let pending: Promise<void> | undefined;
    try {
        publish(fd, encodeNativeFilesystemPolicySnapshot(snapshot(0), protectedTree));
        publish(fd, encodeNativeFilesystemOnceSnapshotMessage(snapshot(0)));
        for (const revoke of [false, true]) {
            pending = assert.rejects(readFile(view(fd, "plain")), {code: "EACCES"});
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
            pending = undefined;
        }
    } finally {
        try {
            // A failed assertion mid-request must wake the blocked open before unmount.
            if (pending) {
                lease.disconnect();
                await pending;
            }
        } finally {
            lease.release();
        }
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

// Compare actual VFS reads with pi.lot's stored-policy evaluator. Model the
// guest's private tree as the highest-priority layer in the reference view.
function checkDecisions(fd: number): void {
    let revision = 0;
    const protection = snapshot(0, [rule(protectedTree, deny)]);
    for (const [first, opposite] of [[allow, deny], [deny, allow]]) {
        for (const layer of [0, 1, 63]) {
            for (const baseDefault of [true, false]) {
                const layers = Array.from({length: layer + 1}, (): Policy[] => []);
                layers[0].push(
                    rule(root + "/plain", first), rule(root + "/plain", opposite),
                    rule(root + "/more", first), rule(protectedTree + "/token", allow),
                    rule(root + "/sib", opposite),
                    rule(root + "/sibling", opposite, PolicyAccessType.FS_WRITE),
                    rule(root + "/sibling", opposite, PolicyAccessType.FS_MMAP),
                );
                layers[layer].push(rule(root + "/more/file", opposite));
                if (baseDefault) layers[layer].push(rule("/", first));
                const base = snapshot(++revision, ...layers);
                // Every path is covered. A miss would wait for a controller reply.
                const once = snapshot(revision, [rule("/", baseDefault ? opposite : first)]);
                publish(fd, encodeNativeFilesystemPolicySnapshot(base, protectedTree));
                publish(fd, encodeNativeFilesystemOnceSnapshotMessage(once));
                const oracle = new NativeFilesystemPolicyBase("wire",
                    () => [...protection.layers, ...base.layers, ...once.layers]);
                for (const name of ["plain", "sibling", "more/file", "private/token"]) {
                    const match = oracle.currentPolicyResult(root + "/" + name, PolicyAccessType.FS_READ);
                    assert.ok(match);
                    if (match.matchedStatus === allow) readable(fd, name);
                    else denied(fd, name);
                }
                oracle.close();
            }
        }
    }
    console.log("PASS", revision * 4, "kernel reads compared with pi.lot policy decisions");
}

function malformedUpdates(): Buffer[] {
    const valid = encodeNativeFilesystemPolicySnapshot(snapshot(2, [rule(root, allow)]), protectedTree);
    const count = Buffer.from(valid);
    count.writeUInt32LE(0xffff_ffff, 16);
    const layer = Buffer.from(valid);
    layer.writeUInt32LE(64, 20 + 12 + Buffer.byteLength(protectedTree));
    const nul = Buffer.from(valid);
    nul[nul.length - 1] = 0;
    const once = encodeNativeFilesystemOnceSnapshotMessage(snapshot(2, [rule(protectedTree, deny)]));
    const protectedOnce = Buffer.from(once);
    protectedOnce[8 + 20 + 4] = 0xff; // Protected records are base-only.
    return [
        valid.subarray(0, 19), valid.subarray(0, -1), once.subarray(0, -1),
        count, layer, nul, protectedOnce,
    ];
}

function withLease(slot: number, test: (lease: ReturnType<typeof acquire>) => void): void {
    const lease = acquire(slot);
    try {
        test(lease);
    } finally {
        lease.release();
    }
}

export function checkWire(): void {
    assert.equal(process.getuid?.(), 1000);
    withLease(24, ({fd}) => checkDecisions(fd));
    const base = encodeNativeFilesystemPolicySnapshot(snapshot(1,
        [rule("/", allow), rule(root + "/more", deny), rule(protectedTree + "/token", allow)],
        [rule(root + "/more/file", allow)],
    ), protectedTree);
    const once = encodeNativeFilesystemOnceSnapshotMessage(snapshot(1, [rule("/", allow)]));
    withLease(0, ({fd}) => {
        denied(fd, "plain");
        publish(fd, base);
        denied(fd, "plain");
        publish(fd, once);
        const retransmission = Buffer.from(base);
        retransmission.writeUInt16LE(0xffff, 20 + 6); // Reserved rule bytes carry no authority.
        publish(fd, retransmission);
        publish(fd, once);
        readable(fd, "plain");
        denied(fd, "private/token"); // Protection overrides the explicit allow.
        denied(fd, "more/file"); // First matching layer wins over later layers and ONCE.

        withLease(1, other => {
            publish(other.fd, encodeNativeFilesystemPolicySnapshot(snapshot(0,
                [rule(root + "/plain", deny), rule(root + "/plain", allow), rule(root + "/sib", deny)],
                [rule(root + "/more", allow)],
            ), protectedTree));
            publish(other.fd, once);
            denied(other.fd, "plain"); // Equal length, first rule wins.
            readable(other.fd, "sibling"); // Component boundary, granted only by ONCE.
            readable(other.fd, "more/file");
            invalidateOpenFile(fd, "plain", () => {
                publish(fd, encodeNativeFilesystemPolicySnapshot(snapshot(2, [rule("/", deny)]), protectedTree));
            });
            invalidateOpenFile(other.fd, "sibling", () => other.disconnect());
        });
    });

    // With no consumer, excessive deny reports must end access, never
    // grow an unbounded queue or leave an old grant live.
    withLease(2, ({fd}) => {
        publish(fd, base);
        publish(fd, once);
        readable(fd, "plain");
        for (let i = 0; i < 1100; i++) denied(fd, "private/token");
        denied(fd, "plain");
        assert.throws(() => writeSync(fd, once), {code: "EPIPE"});
    });

    const poisonSlots = [2, 3, 4, 25, 26, 27, 28, 29, 30, 31];
    const invalid = [
        encodeNativeFilesystemOnceSnapshotMessage(snapshot(0, [])), // Rollback.
        encodeNativeFilesystemPolicySnapshot(snapshot(1, [rule("/", deny)]), protectedTree), // Conflict.
        encodeNativeFilesystemPolicySnapshot(snapshot(2, [rule("/", allow)])), // Missing protection.
        ...malformedUpdates(),
    ];
    const newer = encodeNativeFilesystemPolicySnapshot(snapshot(3, [rule("/", allow)]), protectedTree);
    assert.equal(poisonSlots.length, invalid.length);
    for (const [index, slot] of poisonSlots.entries()) {
        withLease(slot, ({fd}) => {
            publish(fd, base);
            publish(fd, once);
            invalidateOpenFile(fd, "plain", () => {
                assert.throws(() => writeSync(fd, invalid[index]), {code: /^(EINVAL|EPROTO)$/});
            });
            assert.throws(() => writeSync(fd, newer), {code: "EPIPE"});
            denied(fd, "plain");
        });
    }
}
