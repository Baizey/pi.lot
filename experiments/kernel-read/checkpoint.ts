import assert from "node:assert/strict";
import {readdirSync, readFileSync, readlinkSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";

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

// The offline guest has no unrelated user jobs. Inspect the guest PID
// namespace, including processes reparented out of a worker's namespace.
function snapshot() {
    const processes = [];
    for (const pid of readdirSync("/proc").filter(p => /^\d+$/.test(p))) {
        try {
            const status = readFileSync("/proc/" + pid + "/status", "utf8");
            if (/^Kthread:\s+1$/m.test(status)) continue;
            const name = /^Name:\s+(.+)$/m.exec(status)?.[1];
            const zombie = /^State:\s+Z/m.test(status);
            processes.push([pid, name, zombie]);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    const files = ["/trees/edit", "/tmp", "/var/tmp", "/run/user/1000", "/home/pilot", "/dev/shm"]
        .flatMap(dir => readdirSync(dir, {recursive: true}).map(name => dir + "/" + name));
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(line => / - (fuse|pilot_ro|pilot_edit|pilot_runtime)/.test(line));
    return {processes, descriptors: descriptors(), files: files.sort(), mounts};
}

export function checkpoint() {
    const before = snapshot();
    assert.deepEqual(before.processes.filter(p => p[2]), []);
    return async () => {
        // Node closes child pipes on a later event-loop turn. Allow a short
        // bounded settling period but never clean up resources for the tool.
        for (let i = 0; ; i++) {
            await delay(50);
            const after = snapshot();
            try {
                assert.deepEqual(after, before);
                return;
            } catch (error) {
                if (i === 9) throw error;
            }
        }
    };
}
