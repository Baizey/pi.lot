import assert from "node:assert/strict";
import {closeSync, existsSync, fstatSync, readFileSync, readdirSync, readlinkSync, statfsSync} from "node:fs";
import {createRequire} from "node:module";
import {constants} from "node:os";
import {setTimeout as delay} from "node:timers/promises";

export const transport: {
    enable(fd: number): void;
    service(fd: number, ticket: Buffer, testPhase?: 1 | 2 | 3 | 4 | 5): boolean;
    request(op: number, slot: number, receiveFd?: boolean): number;
    watch(fd: number, callback: ((status: number, message: Buffer) => void) | null): void;
} = createRequire(import.meta.url)("/pilot-transport.node");

export const live = () => transport.request(3, 0);
export const peak = () => transport.request(4, 0);
export const total = () => transport.request(5, 0);

// Only an explicit capacity answer may select a fallback. A failed mount
// or a lost response could already have created state in the broker.
export function hasCapacity() {
    const remaining = transport.request(8, 0);
    assert.ok(remaining >= 0, "Failed to query guest capacity: " + remaining);
    return remaining > 0;
}

export function descriptors() {
    const descriptors = [];
    for (const fd of readdirSync("/proc/self/fd")) {
        try {
            descriptors.push(readlinkSync("/proc/self/fd/" + fd));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    return descriptors.sort();
}

export function idle() {
    assert.equal(live(), 0);
    assert.ok(!descriptors().includes("/dev/pilot_ro"));
    assert.deepEqual(readdirSync("/mnt").filter(name => /^pilot-\d+$/.test(name)), []);
    assert.doesNotMatch(readFileSync("/proc/self/mountinfo", "utf8"), / - pilot_(?:ro|edit|runtime) /);
}

const acquireOperation = {read: 1, edit: 6, runtime: 7} as const;
export type ViewMode = keyof typeof acquireOperation;

export function acquire(slot: number, mode: ViewMode = "read") {
    const source = "/mnt/pilot-" + slot;
    const fd = transport.request(acquireOperation[mode], slot);
    assert.equal(fd, 100 + slot, "Guest refused view " + slot + " with result " + fd);
    let connected = true;
    let released = false;
    function disconnect() {
        if (connected) {
            connected = false;
            closeSync(fd);
        }
    }
    function tryRelease() {
        if (released) return true;
        disconnect();
        const result = transport.request(2, slot);
        if (result === -constants.errno.EBUSY) return false;
        assert.equal(result, 0, "Failed to unmount " + source);
        released = true;
        assert.equal(existsSync(source), false);
        return true;
    }
    function release() {
        assert.ok(tryRelease(), "Mount still busy " + source);
    }
    async function releaseAfterWorker() {
        // A worker exiting in another namespace may still hold its last
        // reference for a moment. Disconnect first, never use lazy detach.
        for (const ms of [10, 20, 40, 80, 160]) {
            if (tryRelease()) return;
            await delay(ms);
        }
        release();
    }
    try {
        assert.ok(fstatSync(fd).isCharacterDevice());
        assert.equal(statfsSync(source).type, 0x50494c54);
        return {source, fd, disconnect, release, releaseAfterWorker};
    } catch (error) {
        release();
        throw error;
    }
}
