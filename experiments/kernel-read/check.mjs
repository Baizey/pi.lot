import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const log = readFileSync(process.argv[2], "utf8").replaceAll("\r", "");
assert.match(log, /^PASS kernel read experiment$/m);
assert.match(log, /^PILOT-TEARDOWN-DONE$/m);
assert.doesNotMatch(log, /BUG:|WARNING: CPU:|Oops:|Kernel panic|general protection fault|hung_task:/);
const results = log.split("\n").filter(line => line.startsWith("PILOT_BENCH "))
    .map(line => JSON.parse(line.slice(12)));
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
assert.equal(new Set(samples.hybrid.map(x => x.view)).size, 6);
assert.equal(new Set(results.map(x => x.sha256)).size, 1);
assert.ok(results.every(x => x.lines === 1090));
const orders = Object.values(Object.groupBy(measured, r => r.round)).map(rows => rows.map(r => r.label).join());
assert.equal(new Set(orders).size, 6);
