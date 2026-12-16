// Run as an unprivileged user on a prepared Linux host after build:native.
// node --import jiti/register scripts/benchmark-sandbox-grep.ts /path/to/clean/pi.lot-snapshot [samples]
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, realpathSync} from "node:fs";
import {SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition} from "@earendil-works/pi-coding-agent";
import {initialPolicyDefaults} from "../src/policy/defaults.js";
import {POLICY_AREAS, PolicyAccessType, PolicyFallbackResponse, PolicyLifetime, PolicyResponse} from "../src/policy/types.js";
import {PilotSessionRuntime} from "../src/runtime/PilotSessionRuntime.js";
import {PolicyDao} from "../src/storage/PolicyDao.js";
import {SqliteDatabase} from "../src/storage/sqlite.js";
import {BashTool} from "../src/tools/builtin/BashTool.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";

assert.equal(process.platform, "linux");
assert.notEqual(process.getuid?.(), 0, "Run as an unprivileged user");
assert.ok(process.argv[2], "Supply a frozen pi.lot tree without node_modules");
const cwd = realpathSync(process.argv[2]);
const samples = Number(process.argv[3] ?? 5);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const args = ["-r", "--include=*.ts", "-hF", "--", "NetworkDecision", "."];
const expected = execFileSync("grep", args, {cwd, encoding: "utf8", env: {...process.env, LC_ALL: "C"}})
    .replace(/\n$/, "").split("\n").sort();
const command = 'export LC_ALL=C; TIMEFORMAT="GREP_SECONDS %R"; { time grep -r --include="*.ts" -hF -- NetworkDecision .; } 2>&1';
const defaults = {...initialPolicyDefaults};
for (const area of POLICY_AREAS) defaults[area] = PolicyFallbackResponse.deny;
const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(cwd);
const ctx = {cwd, sessionManager, hasUI: false} as ExtensionToolContext;
const runtime = new PilotSessionRuntime(ctx, {
    openDatabase() {
        const db = SqliteDatabase.open(":memory:");
        const paths = [cwd, "/usr", "/bin", "/lib", "/lib64", "/etc"].filter(existsSync).map(p => realpathSync(p));
        const accessType = PolicyAccessType.FS_READ;
        new PolicyDao(db).upsertPolicies([...new Set(paths)].map(pattern => ({
            pattern,
            info: {[accessType]: {
                accessType, lifetime: PolicyLifetime.SESSION, status: PolicyResponse.ALLOWED, reason: "Read benchmark inputs",
            }},
        })));
        return db;
    },
    policyDefaultsStore: {load: () => defaults, save: () => assert.fail("Unexpected policy save")},
    credentialIpcConfigStore: {load: () => ({unixSockets: []})},
});

try {
    let bash: ToolDefinition | undefined;
    const pi = {registerTool(tool: ToolDefinition) { bash = tool; }} as ExtensionAPI;
    new BashTool(pi, () => runtime, new ToolDisplayRows()).register();
    assert.ok(bash && bash.name === "bash");
    assert.ok(runtime.fullNetworkInspection);
    await runtime.start();
    const broker = runtime.nativeFuseSessionBroker;
    const pid = broker.pid;
    assert.ok(pid);
    const results = [];
    for (let round = 0; round <= samples; round++) {
        const start = performance.now();
        const result: Awaited<ReturnType<ToolDefinition["execute"]>> = await bash.execute(`grep-${round}`, {command, purpose: "Measure recursive grep"},
            AbortSignal.timeout(180_000), undefined, ctx);
        const toolMs = performance.now() - start;
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
        assert.ok(data.exit_code === 0 && !data.truncated, "Bash failed or truncated the scan");
        const lines = data.output.trimEnd().split("\n");
        const timing = /^GREP_SECONDS (\d+\.\d+)$/.exec(lines.pop() ?? "");
        assert.ok(timing, "Missing Bash timing");
        assert.deepEqual(lines.sort(), expected);
        assert.equal(broker.pid, pid);
        assert.equal(broker.activeMountCount, 0);
        assert.equal(broker.mountedFilesystemCount, 0);
        if (round > 0) results.push({grepMs: Math.round(Number(timing[1]) * 1000), toolMs: Math.round(toolMs)});
    }
    console.table(results);
    const median = (times: number[]) => {
        times.sort((a, b) => a - b);
        return (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
    };
    console.log({matches: expected.length, grepMs: median(results.map(r => r.grepMs)), toolMs: median(results.map(r => r.toolMs))});
} finally {
    await runtime.close();
}
