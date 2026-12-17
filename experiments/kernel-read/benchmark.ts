import {lstatSync, readFileSync, unlinkSync} from "node:fs";
import {checkpoint, interruptionChecks} from "./resources.js";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {runWriteWorkloads} from "./write-workloads.js";
import {runMetadataWorkload} from "./metadata-workload.js";
import {runSharedWorkload} from "./shared-workload.js";
import {runRevocationWorkload, runRestrictedEdits} from "./revocation-workload.js";
import {checkRouting} from "./routing-workload.js";
import {checkFallback} from "./fallback-workload.js";
import {PolicyDao} from "../../src/storage/PolicyDao.js";
import {runWorkloads} from "./workloads.js";
import {idle, total} from "./lease.js";
import {
    createBashToolDefinition, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {initialPolicyDefaults} from "../../src/policy/defaults.js";
import {POLICY_AREAS, PolicyAccessType, PolicyFallbackResponse, PolicyLifetime, PolicyResponse} from "../../src/policy/types.js";
import {PilotSessionRuntime} from "../../src/runtime/PilotSessionRuntime.js";
import {SqliteDatabase} from "../../src/storage/sqlite.js";
import {BashTool} from "../../src/tools/builtin/BashTool.js";
import {ToolDisplayRows} from "../../src/tui/tool/ToolDisplayRows.js";
import {testMount, workerCheck} from "./adapter.js";

const cwd = "/trees";
const labels = ["raw", "stock", "hybrid"] as const;
const digest = "bd427141fd67acb320fc3987d16eb4c59018053526ce83e5cd78982d9cf3e898";
const searches = {
    grep: 'grep -r --include="*.ts" -hF -- NetworkDecision large',
    rg: 'rg --no-config --hidden --no-ignore --threads 2 --color never --no-heading --no-line-number ' +
        '--no-filename -g "*.ts" -F -- NetworkDecision large',
};

export async function benchmark() {
    const count = total();
    await testMount("edit", () => testMount("edit", async () => {}));
    for (const route of [undefined, "mixed", 18] as const) {
        for (const [first, second] of [[route, "edit"], ["edit", route]] as const) {
            await testMount(first, async () => {
                await assert.rejects(testMount(second, async () => assert.fail("Worker launched")),
                    /Incompatible guest workspace access/);
            });
        }
    }
    assert.equal(total(), count);
    console.log("PASS guest excludes uncoordinated writers before provisioning");
    await session("revocation");
    await session("edit");
    await session("search");
}

async function session(kind: "revocation" | "edit" | "search") {
    assert.notEqual(process.getuid?.(), 0);
    idle();
    const clean = checkpoint();
    const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(cwd);
    const ctx = {cwd, sessionManager, hasUI: false} as ExtensionToolContext;
    const raw = createBashToolDefinition(cwd);
    const defaults = {...initialPolicyDefaults};
    for (const area of POLICY_AREAS) defaults[area] = PolicyFallbackResponse.deny;
    defaults.fs_read = PolicyFallbackResponse.allow;
    const database = SqliteDatabase.open(":memory:");
    if (kind !== "search") {
        const rule = (pattern: string, accessType: PolicyAccessType, status = PolicyResponse.ALLOWED) => ({
            pattern, info: {[accessType]: {
                accessType, status, lifetime: PolicyLifetime.LOCAL, reason: "Guest fixture",
            }},
        });
        // Keep probe and loader faults authorized when the read fallback changes.
        // A descendant rule below /usr would disable the paired runtime.
        new PolicyDao(database).upsertPolicies(kind === "revocation" ? [
            rule("/usr", PolicyAccessType.FS_READ),
            rule("/mmap-checks", PolicyAccessType.FS_READ),
            rule("/trees/edit/restricted", PolicyAccessType.FS_WRITE),
            rule("/trees/edit/restricted/locked", PolicyAccessType.FS_WRITE, PolicyResponse.DENIED),
            rule("/trees/edit/restricted/locked", PolicyAccessType.FS_READ, PolicyResponse.DENIED),
        ] : [
            rule("/trees/edit", PolicyAccessType.FS_WRITE),
            rule("/trees/edit/shared/allowed", PolicyAccessType.FS_MMAP),
        ]);
    }
    const runtime = new PilotSessionRuntime(ctx, {
        openDatabase: () => database,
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
        if (kind === "revocation") {
            await runRevocationWorkload(bash, ctx, runtime.policyRuntime);
            await runRestrictedEdits(bash, ctx);
            assert.equal(broker.activeMountCount, 0);
            assert.equal(broker.mountedFilesystemCount, 0);
            return;
        }
        if (kind === "edit") {
            const count = total();
            await runWriteWorkloads(raw, bash, ctx);
            assert.equal(total(), count + 2 * 2);
            await runMetadataWorkload(bash, ctx);
            assert.equal(total(), count + 2 * 3);
            await runSharedWorkload(bash, ctx);
            assert.equal(total(), count + 2 * 5);
            await checkRouting(bash, ctx, runtime.policyRuntime);
            assert.equal(total(), count + 2 * 9 + 1); // One workspace-only fallback.
            await checkFallback(bash, ctx, runtime.policyRuntime, broker);
            assert.equal(broker.activeMountCount, 0);
            assert.equal(broker.mountedFilesystemCount, 0);
            return;
        }
        await runWorkloads(bash, ctx);
        await interruptionChecks(bash, ctx);
        const cleaned = checkpoint();
        // Warm up each pair. Alternate the first search program and run
        // all six backend orders for each program on the same corpus.
        for (let round = 0; round < 7; round++) {
            const offset = round ? (round - 1) % labels.length : 0;
            const order = [...labels.slice(offset), ...labels.slice(0, offset)];
            if (round > labels.length) order.reverse();
            const programs = Object.entries(searches);
            if (round % 2) programs.reverse();
            const jobs = programs.flatMap(([program, search]) => order.map(label => ({program, search, label})));
            for (const {program, search, label} of jobs) {
                const mount = label === "hybrid" ? 10 + round : undefined;
                const count = total();
                const tool = label === "raw" ? raw : bash;
                const command = 'export LC_ALL=C; TIMEFORMAT="SEARCH_TIMES %R %U %S"; { time ' + search + '; } 2>&1';
                const params = label === "raw" ? {command} : {
                    command: workerCheck(mount ? "hybrid" : "none") + command,
                    purpose: "Measure " + program + " over the fixed TypeScript corpus",
                };
                const start = performance.now();
                const result: Awaited<ReturnType<ToolDefinition["execute"]>> = await testMount(mount, () => tool.execute(
                    `${program}-${label}-${round}`, params, AbortSignal.timeout(180_000), undefined, ctx,
                ));
                const ms = +(performance.now() - start).toFixed(3);
                const data = result.structuredContent;
                assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
                assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1000));
                // Pi persists the full stream when its display preview truncates.
                // The benchmark owns these results. Consume only the exact file
                // returned by the tool, then run the ordinary no-leaks check.
                const {details} = result;
                assert.ok(details && typeof details === "object" && "fullOutputPath" in details);
                const log = details.fullOutputPath;
                assert.ok(typeof log === "string");
                assert.match(log, /^\/tmp\/pilot-outputs\/pi-bash-[0-9a-f]+\.log$/);
                const stat = lstatSync(log);
                assert.ok(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1);
                assert.equal(readFileSync(log, "utf8"), data.output);
                unlinkSync(log);
                const lines = data.output.trimEnd().split("\n");
                const view = label === "raw" ? "none" : lines.shift()?.replace(/^VIEW_CHECK /, "");
                if (mount) assert.match(view ?? "", /^\d+:\d+$/);
                else assert.equal(view, "none");
                idle();
                assert.equal(total(), count + (mount ? 2 : 0));
                const timing = /^SEARCH_TIMES (\d+\.\d+) (\d+\.\d+) (\d+\.\d+)$/.exec(lines.pop() ?? "");
                assert.ok(timing, "Missing " + program + " timing");
                const [searchMs, userMs, sysMs] = timing.slice(1).map(s => Math.round(Number(s) * 1000));
                const sha256 = createHash("sha256").update(lines.sort().join("\n") + "\n").digest("hex");
                assert.equal(lines.length, 1090);
                assert.equal(sha256, digest);
                assert.equal(broker.pid, pid);
                assert.equal(broker.activeMountCount, 0);
                assert.equal(broker.mountedFilesystemCount, 0);
                await cleaned();
                console.log("PILOT_BENCH " + JSON.stringify({
                    program, label, event: "result", round, mount, view, ms, searchMs, userMs, sysMs, lines: lines.length, sha256,
                }));
            }
        }
    } finally {
        await runtime.close();
        await clean();
    }
    console.log("PASS no leftover processes, zombies, descriptors, files or mounts");
}
