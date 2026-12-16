// Run as an unprivileged user on a prepared Linux host after build:native.
// node --import jiti/register scripts/benchmark-sandbox-grep.ts /path/to/clean/pi.lot-snapshot [samples] [--raw-pi]
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, realpathSync} from "node:fs";
import {
    createBashToolDefinition, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

assert.equal(process.platform, "linux");
assert.notEqual(process.getuid?.(), 0, "Run as an unprivileged user");
const argv = process.argv.slice(2);
const rawPi = argv.at(-1) === "--raw-pi";
if (rawPi) argv.pop();
assert.ok(argv[0] && argv.length <= 2, "Supply a frozen pi.lot tree without node_modules");
const cwd = realpathSync(argv[0]);
const samples = Number(argv[1] ?? 5);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const args = ["-r", "--include=*.ts", "-hF", "--", "NetworkDecision", "."];
const expected = execFileSync("grep", args, {cwd, encoding: "utf8", env: {...process.env, LC_ALL: "C"}})
    .replace(/\n$/, "").split("\n").sort();
const command = 'export LC_ALL=C; TIMEFORMAT="GREP_SECONDS %R %U %S"; { time grep -r --include="*.ts" -hF -- NetworkDecision .; } 2>&1';
const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(cwd);
const ctx = {cwd, sessionManager, hasUI: false} as ExtensionToolContext;

if (rawPi) {
    await measure(createBashToolDefinition(cwd));
} else {
    await measurePilot();
}

async function measurePilot() {
    // Keep the baseline process free of pi.lot imports and sandbox initialization.
    const {initialPolicyDefaults} = await import("../src/policy/defaults.js");
    const {POLICY_AREAS, PolicyAccessType, PolicyFallbackResponse, PolicyLifetime, PolicyResponse} = await import("../src/policy/types.js");
    const {PilotSessionRuntime} = await import("../src/runtime/PilotSessionRuntime.js");
    const {PolicyDao} = await import("../src/storage/PolicyDao.js");
    const {SqliteDatabase} = await import("../src/storage/sqlite.js");
    const {BashTool} = await import("../src/tools/builtin/BashTool.js");
    const {ToolDisplayRows} = await import("../src/tui/tool/ToolDisplayRows.js");

    const defaults = {...initialPolicyDefaults};
    for (const area of POLICY_AREAS) defaults[area] = PolicyFallbackResponse.deny;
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
        await measure(bash, () => {
            assert.equal(broker.pid, pid);
            assert.equal(broker.activeMountCount, 0);
            assert.equal(broker.mountedFilesystemCount, 0);
        });
    } finally {
        await runtime.close();
    }
}

async function measure(bash: ToolDefinition | ReturnType<typeof createBashToolDefinition>, checkMounts?: () => void) {
    const params = rawPi ? {command} : {command, purpose: "Measure recursive grep"};
    const results = [];
    for (let round = 0; round <= samples; round++) {
        const start = performance.now();
        const result: Awaited<ReturnType<ToolDefinition["execute"]>> = await bash.execute(`grep-${round}`, params,
            AbortSignal.timeout(180_000), undefined, ctx);
        const toolMs = performance.now() - start;
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
        assert.ok(data.exit_code === 0 && !data.truncated, "Bash failed or truncated the scan");
        const lines = data.output.trimEnd().split("\n");
        const timing = /^GREP_SECONDS (\d+\.\d+) (\d+\.\d+) (\d+\.\d+)$/.exec(lines.pop() ?? "");
        assert.ok(timing, "Missing Bash timing");
        assert.deepEqual(lines.sort(), expected);
        checkMounts?.();
        if (round > 0) {
            const [grepMs, grepUserMs, grepSysMs] = timing.slice(1).map(seconds => Math.round(Number(seconds) * 1000));
            results.push({grepMs, grepUserMs, grepSysMs, outsideGrepMs: Math.round(toolMs) - grepMs, toolMs: Math.round(toolMs)});
        }
    }
    console.table(results);
    const median = (times: number[]) => {
        times.sort((a, b) => a - b);
        return (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
    };
    console.log({
        tool: rawPi ? "Pi" : "pi.lot",
        matches: expected.length,
        grepMs: median(results.map(r => r.grepMs)),
        grepUserMs: median(results.map(r => r.grepUserMs)),
        grepSysMs: median(results.map(r => r.grepSysMs)),
        outsideGrepMs: median(results.map(r => r.outsideGrepMs)),
        toolMs: median(results.map(r => r.toolMs)),
    });
}
