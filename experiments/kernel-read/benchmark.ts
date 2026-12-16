import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {
    createBashToolDefinition, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {initialPolicyDefaults} from "../../src/policy/defaults.js";
import {POLICY_AREAS, PolicyFallbackResponse} from "../../src/policy/types.js";
import {PilotSessionRuntime} from "../../src/runtime/PilotSessionRuntime.js";
import {SqliteDatabase} from "../../src/storage/sqlite.js";
import {BashTool} from "../../src/tools/builtin/BashTool.js";
import {ToolDisplayRows} from "../../src/tui/tool/ToolDisplayRows.js";
import {testMount} from "./adapter.js";

const cwd = "/trees";
const labels = ["raw", "stock", "hybrid"] as const;
const digest = "bd427141fd67acb320fc3987d16eb4c59018053526ce83e5cd78982d9cf3e898";
const grep = 'export LC_ALL=C; TIMEFORMAT="GREP_TIMES %R %U %S"; { time grep -r --include="*.ts" -hF -- NetworkDecision large; } 2>&1';

// Check the actual command namespace before timing. A failed bind must never
// turn into a plausible-looking stock sample.
function workerCheck(device: string) {
    return `
        for fd in {100..117}; do [[ ! -L /proc/self/fd/$fd ]] || exit 90; done
        root_fuse=0
        view=none
        while read -r id pid dev root where flags tail; do
            if [[ "$where" == / && " $tail " == *" - fuse"* ]]; then root_fuse=1; fi
            if [[ "$where" == /trees ]]; then
                [[ "$view" == none && "$root" == / && " $tail " == *" - pilot_ro "* ]] || exit 91
                for flag in ro noexec nodev nosuid; do
                    [[ ",$flags," == *",$flag,"* ]] || exit 92
                done
                view=$dev
            fi
        done < /proc/self/mountinfo
        [[ "$PWD" == /trees && "$root_fuse" == 1 && "$view" == "${device}" ]] || exit 93
        echo "VIEW_CHECK $view"
    `;
}

function testDevices() {
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(row => row.split(" "));
    const devices = Array.from({length: 7}, (_, i) => {
        const path = "/mnt/pilot-" + (10 + i);
        const rows = mounts.filter(row => row[4] === path);
        assert.equal(rows.length, 1, path);
        const [row] = rows;
        assert.equal(row[row.indexOf("-") + 1], "pilot_ro");
        assert.match(row[2], /^\d+:\d+$/);
        return row[2];
    });
    assert.equal(new Set(devices).size, devices.length, "Each scan needs a fresh test filesystem");
    return devices;
}

export async function benchmark() {
    assert.notEqual(process.getuid?.(), 0);
    const devices = testDevices();
    const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(cwd);
    const ctx = {cwd, sessionManager, hasUI: false} as ExtensionToolContext;
    const raw = createBashToolDefinition(cwd);
    const defaults = {...initialPolicyDefaults};
    for (const area of POLICY_AREAS) defaults[area] = PolicyFallbackResponse.deny;
    defaults.fs_read = PolicyFallbackResponse.allow;
    const runtime = new PilotSessionRuntime(ctx, {
        openDatabase: () => SqliteDatabase.open(":memory:"),
        policyDefaultsStore: {load: () => defaults, save: () => assert.fail("Unexpected policy save")},
        credentialIpcConfigStore: {load: () => ({unixSockets: []})},
        onHumanPolicyWaitChange(active) {if (active) assert.fail("Unexpected policy prompt")},
    });
    try {
        let bash: ToolDefinition | undefined;
        const registry = {registerTool(tool: ToolDefinition) {bash = tool;}} as ExtensionAPI;
        new BashTool(registry, () => runtime, new ToolDisplayRows()).register();
        assert.ok(bash && bash.name === "bash" && runtime.fullNetworkInspection);
        await runtime.start();
        const broker = runtime.nativeFuseSessionBroker;
        const pid = broker.pid;
        assert.ok(pid);
        // Warm up all three, then rotate the first call in each timed round.
        for (let round = 0; round < devices.length; round++) {
            const offset = round ? (round - 1) % labels.length : 0;
            const order = [...labels.slice(offset), ...labels.slice(0, offset)];
            if (round > labels.length) order.reverse();
            for (const label of order) {
                const mount = label === "hybrid" ? 10 + round : undefined;
                const view = label === "hybrid" ? devices[round] : "none";
                const tool = label === "raw" ? raw : bash;
                const params = label === "raw" ? {command: grep} :
                    {command: workerCheck(view) + grep, purpose: "Measure recursive grep over the fixed TypeScript corpus"};
                const start = performance.now();
                const result: Awaited<ReturnType<ToolDefinition["execute"]>> = await testMount(mount, () => tool.execute(
                    `grep-${label}-${round}`, params, AbortSignal.timeout(180_000), undefined, ctx,
                ));
                const ms = +(performance.now() - start).toFixed(3);
                const data = result.structuredContent;
                assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
                assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1000));
                const lines = data.output.trimEnd().split("\n");
                if (label !== "raw") assert.equal(lines.shift(), `VIEW_CHECK ${view}`);
                const timing = /^GREP_TIMES (\d+\.\d+) (\d+\.\d+) (\d+\.\d+)$/.exec(lines.pop() ?? "");
                assert.ok(timing, "Missing grep timing");
                const [grepMs, userMs, sysMs] = timing.slice(1).map(s => Math.round(Number(s) * 1000));
                const sha256 = createHash("sha256").update(lines.sort().join("\n") + "\n").digest("hex");
                assert.equal(lines.length, 1090);
                assert.equal(sha256, digest);
                assert.equal(broker.pid, pid);
                assert.equal(broker.activeMountCount, 0);
                assert.equal(broker.mountedFilesystemCount, 0);
                console.log("PILOT_BENCH " + JSON.stringify({
                    label, event: "result", round, mount, view, ms, grepMs, userMs, sysMs, lines: lines.length, sha256,
                }));
            }
        }
    } finally {
        await runtime.close();
    }
}
