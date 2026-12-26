import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const log = readFileSync(process.argv[2], "utf8").replaceAll("\r", "");
const lines = log.split("\n");
for (const marker of [
    "PILOT-DISCONNECT-DONE",
    "PASS 48 kernel reads compared with pi.lot policy decisions",
    "PASS stale approval rejected and missing grant denied",
    "PASS snapshot precedence, protected tree, isolation, conflicting and malformed updates",
    "PASS live PolicyRuntime, ONCE, retained reads, permissions, replacement and links",
    "PASS cancellation during approval",
    "PASS dropped descriptor, busy unmount and duplicate release",
    "PASS concurrent views, worker pool progress, capacity and reuse",
    "PASS kernel read IO",
    "PASS runtime execution, private mappings, write protection and read revocation",
    "PASS independent write policy, ONCE, revocation, protected paths and stale targets",
    "PASS exclusive read-only creation, revocation and handle isolation",
    "PASS kernel write IO",
    "PASS guest excludes uncoordinated writers before provisioning",
    "PASS rmdir policy, parent and child replacement and lower permissions",
    "PASS broker tickets, revocation, replacement and cancellation",
    "PASS chmod policy, revocation, stale targets and concurrent operations",
    "PASS kernel edit edges",
    "PASS private copy-on-write mappings and read, write and mmap revocation",
    "PASS mkdir, directory sync, cross-directory rename policy and contention",
    "PASS directory moves, subtree policy, stale handles and metadata",
    "PASS stock and mixed Bash metadata, links, directory changes and statfs",
    "PASS stock and mixed Bash shared mmap writeback and denial",
    "PASS stock Git writes, pre-launch FUSE fallback and concurrent mixed workers",
    "PASS stock and kernel edit Git commits, object integrity and restore",
    "PASS ordinary Bash discovery, capacity fallback, late policy change and no replay",
    "PASS read-only symlink policy, target checks and replacement",
    "PASS raw, stock and kernel Bash writes",
    "PASS raw, stock and kernel Git index, restore and clean",
    "PASS interrupted edit preserves completed writes and releases inherited descriptors",
    "PASS read-only mmap and fault-time revocation",
    "PASS stock and hybrid Bash live read revocation, mapping faults and recovery",
    "PASS stock, ordinary and edit Bash nested denials and writable sibling",
    "PASS stock and hybrid Bash git",
    "PASS stock and hybrid Bash search",
    "PASS stock and hybrid Bash reads",
    "PASS parallel Bash workers",
    "PASS pre-cancel, nonzero exit, running child cancellation, timeout and recovery",
    "PASS no leftover processes, zombies, descriptors, files or mounts",
    "PASS kernel read experiment",
    "PASS runtime program and library digests unchanged",
    "PILOT-TEARDOWN-DONE",
]) assert.equal(lines.filter(line => line === marker).length, 1, marker);
assert.doesNotMatch(log, /BUG:|WARNING: CPU:|Oops:|Kernel panic|general protection fault|hung_task:|blocked for more than|Out of memory:|KASAN:|UBSAN:/i);
// The disconnect probe deliberately leaves exactly one child pinning slot zero.
const recovery = lines.slice(0, lines.indexOf("PILOT-DISCONNECT-DONE"));
assert.equal(recovery.filter(line => /^Stopping leftover guest child \d+$/.test(line)).length, 1);
assert.equal(recovery.filter(line => line === "Cleaning up unreleased view /mnt/pilot-0").length, 1);
assert.doesNotMatch(log.slice(log.indexOf("PILOT-DISCONNECT-DONE")), /Stopping leftover|Cleaning up unreleased|BENCHMARK-RC=[1-9]/);
const results = lines.filter(line => line.startsWith("PILOT_BENCH ")).map(line => JSON.parse(line.slice(12)));
assert.equal(results.length, 42);

const labels = ["raw", "stock", "hybrid"];
const median = xs => {
    const sorted = xs.slice().sort((a, b) => a - b);
    assert.ok(sorted.every(x => Number.isFinite(x) && x > 0));
    return (sorted[Math.floor((xs.length - 1) / 2)] + sorted[Math.floor(xs.length / 2)]) / 2;
};
function batches(name) {
    const records = lines.filter(line => line.startsWith(name + " "));
    assert.equal(records.length, 3);
    return label => {
        const key = name + " " + label + " ";
        const line = records.find(entry => entry.startsWith(key));
        assert.ok(line, key);
        const values = JSON.parse(line.slice(key.length));
        assert.ok(Array.isArray(values) && values.length === 5);
        return values;
    };
}
const edits = batches("EDIT_BENCH"), modes = batches("MODE_BENCH"), directories = batches("DIR_BENCH");
const checkouts = batches("CHECKOUT_BENCH"), launches = batches("LAUNCH_BENCH");
for (const label of ["raw", "stock", "edit"]) {
    const samples = edits(label), modeSamples = modes(label), dirSamples = directories(label);
    const checkoutSamples = checkouts(label), launchSamples = launches(label);
    console.log(label, JSON.stringify({replace32Ms: median(samples), samples,
        chmod32Ms: median(modeSamples), modeSamples, mkdirRmdir32Ms: median(dirSamples), dirSamples,
        checkoutMs: median(checkoutSamples), checkoutSamples, launchMs: median(launchSamples), launchSamples}));
}
for (const program of ["grep", "rg"]) {
    const calls = results.filter(r => r.program === program);
    assert.equal(calls.length, 21);
    assert.deepEqual(calls.filter(r => r.round === 0).map(r => r.label), labels);
    const measured = calls.filter(r => r.round > 0);
    const orders = Object.values(Object.groupBy(measured, r => r.round)).map(rows => rows.map(r => r.label).join());
    assert.equal(new Set(orders).size, 6);
    for (const label of labels) {
        const rows = measured.filter(row => row.label === label);
        assert.deepEqual(rows.map(x => x.round), [1, 2, 3, 4, 5, 6]);
        const samples = rows.map(x => x.searchMs), toolSamples = rows.map(x => x.ms);
        console.log(program, label, JSON.stringify({
            searchMs: median(samples), toolMs: median(toolSamples), samples, toolSamples,
        }));
    }
}
for (const row of results) {
    if (row.label === "hybrid") {
        assert.match(row.view, /^\d+:\d+$/);
        assert.equal(row.mount, row.round + 10);
    } else {
        assert.equal(row.view, "none");
        assert.equal(row.mount, undefined);
    }
    assert.equal(row.sha256, "bd427141fd67acb320fc3987d16eb4c59018053526ce83e5cd78982d9cf3e898");
    assert.equal(row.lines, 1090);
}
