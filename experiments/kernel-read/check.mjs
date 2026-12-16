import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const log = readFileSync(process.argv[2], "utf8").replaceAll("\r", "");
const lines = log.split("\n");
for (const marker of [
    "PILOT-DISCONNECT-DONE",
    "PASS 48 kernel reads compared with pi.lot policy decisions",
    "PASS dropped descriptor, busy unmount and duplicate release",
    "PASS concurrent views, worker pool progress, capacity and reuse",
    "PASS kernel read IO",
    "PASS independent write policy, ONCE, revocation, protected paths and stale targets",
    "PASS kernel write IO",
    "PASS stock and kernel Bash writes",
    "PASS interrupted edit preserves completed writes and releases inherited descriptors",
    "PASS read-only mmap and fault-time revocation",
    "PASS stock and hybrid Bash git",
    "PASS stock and hybrid Bash search",
    "PASS stock and hybrid Bash reads",
    "PASS parallel Bash workers",
    "PASS pre-cancel, nonzero exit, running child cancellation, timeout and recovery",
    "PASS no leftover processes, zombies, descriptors, files or mounts",
    "PASS kernel read experiment",
    "PILOT-TEARDOWN-DONE",
]) assert.equal(lines.filter(line => line === marker).length, 1, marker);
assert.doesNotMatch(log, /BUG:|WARNING: CPU:|Oops:|Kernel panic|general protection fault|hung_task:|blocked for more than|Out of memory:|KASAN:|UBSAN:/i);
assert.doesNotMatch(log.slice(log.indexOf("PILOT-DISCONNECT-DONE")), /Stopping leftover|Cleaning up unreleased|BENCHMARK-RC=[1-9]/);
const results = lines.filter(line => line.startsWith("PILOT_BENCH ")).map(line => JSON.parse(line.slice(12)));
assert.equal(results.length, 21);

const labels = ["raw", "stock", "hybrid"];
const measured = results.filter(r => r.round > 0);
const samples = Object.groupBy(measured, r => r.label);
const median = xs => {
    const sorted = xs.slice().sort((a, b) => a - b);
    assert.ok(sorted.every(x => Number.isFinite(x) && x > 0));
    return (sorted[2] + sorted[3]) / 2;
};
for (const label of labels) {
    const rows = samples[label];
    assert.deepEqual(rows.map(x => x.round), [1, 2, 3, 4, 5, 6]);
    console.log(label, JSON.stringify({
        grepMs: median(rows.map(x => x.grepMs)),
        toolMs: median(rows.map(x => x.ms)),
        samples: rows.map(x => x.grepMs),
    }));
}
assert.deepEqual(results.filter(r => !r.round).map(r => r.label), labels);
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
const orders = Object.values(Object.groupBy(measured, r => r.round)).map(rows => rows.map(r => r.label).join());
assert.equal(new Set(orders).size, 6);
