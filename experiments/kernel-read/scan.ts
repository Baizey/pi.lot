// Bundle this entry directly, without the experimental import redirects. The
// stock bundle uses the same entry and checkpoint with the base commit's src.
import assert from "node:assert/strict";
import {createHook} from "node:async_hooks";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {closeSync, lstatSync, openSync, readFileSync, readSync, rmSync, statfsSync, symlinkSync, writeSync} from "node:fs";
import {createRequire} from "node:module";
import {mock} from "node:test";
import {
    createBashToolDefinition, SessionManager, type ExtensionAPI, type ExtensionToolContext, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {initialPolicyDefaults} from "../../src/policy/defaults.js";
import {prepareHostCredentialIpc} from "../../src/policy/network/ipc/HostCredentialIpc.js";
import {TlsCertificateAuthority} from "../../src/policy/network/TlsCertificateAuthority.js";
import {POLICY_AREAS, PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse} from "../../src/policy/types.js";
import {ManagedChildProcess} from "../../src/runtime/ManagedChildProcess.js";
import {PilotSessionRuntime} from "../../src/runtime/PilotSessionRuntime.js";
import {PolicyDao} from "../../src/storage/PolicyDao.js";
import {SqliteDatabase} from "../../src/storage/sqlite.js";
import {BashTool} from "../../src/tools/builtin/BashTool.js";
import {ToolDisplayRows} from "../../src/tui/tool/ToolDisplayRows.js";
import {checkpoint} from "./checkpoint.js";
import {checkMutation, runDirty, runMutableProbe, seedDirtyPolicies} from "./mutable.js";

const label = process.argv[2];
const rounds = Number(process.argv[3] ?? 2);
assert.ok(["stock", "auto", "checks", "off", "raw"].includes(label));
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
assert.equal(process.getuid?.(), 1000);
const workload = process.argv[4] ?? "frozen";
assert.ok(["frozen", "changes", "dirty", "mutable", "live"].includes(workload));
const cwd = workload === "frozen" ? "/trees" : "/trees/edit";
const input = workload === "frozen" ? "/trees/large" : cwd;
const expectedHash = "bd427141fd67acb320fc3987d16eb4c59018053526ce83e5cd78982d9cf3e898";
const digest = (lines: string[]) => createHash("sha256").update(lines.sort().join("\n") + "\n").digest("hex");
const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(cwd);
const ctx = {cwd, sessionManager, hasUI: false} as ExtensionToolContext;
const searches = {
    grep: '/usr/bin/grep -r --include="*.ts" -hF -- NetworkDecision large',
    rg: '/usr/bin/rg --no-config --hidden --no-ignore --threads 2 --color never --no-heading --no-line-number ' +
        '--no-filename -g "*.ts" -F -- NetworkDecision large',
};

// Keep command text and output unchanged. Verify the actual mount sources
// at launch so a silent FUSE fallback cannot count as an accelerated sample.
const launches: boolean[] = [];
let checkGrant: ((source: string) => void) | undefined;
const spawn = ManagedChildProcess.spawn;
const observer = mock.method(ManagedChildProcess, "spawn", (options: Parameters<typeof spawn>[0]) => {
    if (options.name === "network sandbox worker") {
        const args = options.arguments!;
        const root = args.indexOf("--bind");
        assert.ok(root >= 0 && args[root + 2] === "/" && statfsSync(args[root + 1]).type === 0x65735546);
        const views = args.flatMap((arg, i) => arg === input && args[i - 1] !== "--chdir" ? [i] : []);
        assert.ok(views.length <= 1);
        for (const i of views) {
            assert.equal(args[i - 2], "--ro-bind");
            assert.match(args[i - 1], /^\/dev\/pilot-scan\/view-\d+$/);
            assert.equal(statfsSync(args[i - 1]).type, 0x50494c54);
            checkGrant?.(args[i - 1]);
        }
        launches.push(views.length === 1);
    }
    return spawn(options);
});

function consumeLog(details: unknown, output?: string) {
    assert.ok(details && typeof details === "object" && "fullOutputPath" in details);
    const file = details.fullOutputPath;
    assert.ok(typeof file === "string");
    assert.match(file, /^\/tmp\/pilot-outputs\/pi-bash-[0-9a-f]+\.log$/);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.uid === process.getuid?.() && stat.nlink === 1);
    if (output !== undefined) assert.equal(readFileSync(file, "utf8"), output);
    rmSync(file);
}

async function exercise(tool: ToolDefinition | ReturnType<typeof createBashToolDefinition>, runtime?: PilotSessionRuntime) {
    const broker = runtime?.nativeFuseSessionBroker;
    const pid = broker?.pid;
    let id = 0;
    function execute(command: string, signal = AbortSignal.timeout(90_000), update?: Parameters<ToolDefinition["execute"]>[3], timeout?: number) {
        launches.length = 0;
        const params = {command, purpose: "Verify repository scans", timeout};
        return tool.execute("scan-" + ++id, params, signal, update, ctx);
    }
    async function run(command: string, accelerated = false, exit = 0) {
        const start = performance.now();
        const result = await execute(command);
        const ms = +(performance.now() - start).toFixed(3);
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
        assert.ok(data.exit_code === exit && !data.truncated, data.output.slice(0, 1000));
        assert.deepEqual(launches, broker ? [accelerated] : []);
        if (broker) {
            assert.ok(pid && broker.pid === pid);
            assert.equal(broker.activeMountCount, 0);
            assert.equal(broker.mountedFilesystemCount, 0);
        }
        return {ms, output: data.output, details: result.details};
    }

    await run("true"); // Establish session-scoped policy files.
    if (workload === "dirty") return runDirty(label, run);
    if (workload === "changes") {
        checkGrant = checkMutation;
        try {
            return await runMutableProbe(label, run);
        } finally {
            checkGrant = undefined;
        }
    }
    const clean = checkpoint();
    if (workload === "live") {
        // This compound command must stay on FUSE. Time the actual traversal
        // inside one Bash call to exclude sandbox setup and teardown.
        const walk = await run("LC_ALL=C; set -o pipefail; TIMEFORMAT='%R'; " +
            "for i in 0 1 2 3; do { time find large -type f -name '*.ts' -print | wc -l; } 2>&1 || exit 1; done");
        const rows = walk.output.trim().split("\n");
        assert.equal(rows.length, 8, walk.output);
        for (let round = 0; round < 4; ++round) {
            assert.equal(rows[2 * round].trim(), "4130");
            const seconds = rows[2 * round + 1];
            assert.match(seconds, /^\d+\.\d+$/);
            console.log("WALK_BENCH " + JSON.stringify({label, round, ms: Math.round(Number(seconds) * 1000)}));
        }
        await clean();
        // Change just one byte after Bash starts streaming real matches.
        // Either complete version can be observed, depending on walk order.
        const suffix = "/large/p1/active-writer.ts";
        const before = "NetworkDecision active-writer A";
        const after = "NetworkDecision active-writer B";
        const fd = openSync(cwd + suffix, "wx", 0o600);
        let changed = false;
        let source: string | undefined;
        checkGrant = mount => { source = mount; };
        try {
            writeSync(fd, before + "\n");
            const result = await execute(searches.grep, undefined, update => {
                if (changed || !update.content.some(c => c.type === "text" && c.text.includes("NetworkDecision"))) return;
                changed = true;
                assert.equal(writeSync(fd, "B", before.length - 1), 1);
                if (source) assert.equal(readFileSync(source + suffix, "utf8"), after + "\n");
            });
            assert.ok(changed);
            assert.deepEqual(launches, broker ? [label === "auto"] : []);
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated);
            consumeLog(result.details, data.output);
            const lines = data.output.trimEnd().split("\n");
            const stable = lines.filter(line => line !== before && line !== after);
            assert.equal(lines.length, 1091);
            assert.equal(stable.length, 1090);
            assert.equal(digest(stable), expectedHash);
            assert.equal(readFileSync(cwd + suffix, "utf8"), after + "\n");
        } finally {
            checkGrant = undefined;
            closeSync(fd);
            rmSync(cwd + suffix);
        }
        return clean();
    }
    if (workload === "mutable" && label === "auto") {
        const client = createRequire(import.meta.url)("/usr/local/lib/pilot/scan-client.node");
        const validation = client.validate(cwd, ".");
        validation.cancel();
        validation.cancel();
        assert.equal(await validation, false);
        validation.cancel();
        assert.equal(await client.validate("/tmp", "."), false);
        assert.equal(await client.validate(cwd + "/../edit", "."), false);
        assert.equal(await client.validate(cwd + "\0ignored", "."), false);
        await clean();
        assert.equal(await client.validate(cwd, "../edit"), false);
        assert.equal(await client.validate(cwd, "large/p1/package.json"), false);
        const file = await run('/usr/bin/grep -rF -- \'"name": "pilot"\' large/p1/package.json');
        assert.match(file.output, /"name": "pilot"/);
        await clean();
        const abort = new AbortController();
        const hook = createHook({init(_id, type) {
            if (type === "pilot:scan") queueMicrotask(() => abort.abort());
        }}).enable();
        try {
            await assert.rejects(execute(searches.grep, abort.signal), /Command aborted/);
            assert.ok(abort.signal.aborted);
            assert.deepEqual(launches, []);
        } finally {
            hook.disable();
        }
        await clean();
        await assert.rejects(execute(searches.grep, undefined, undefined, 0.001), /timed out after 0.001 seconds/);
        assert.deepEqual(launches, []);
        await clean();
        console.log("PASS mutable cancellation and command timeout before launch");
    }
    async function measure(program: keyof typeof searches, round: number, accelerated: boolean) {
        const {ms, output, details} = await run(searches[program], accelerated);
        consumeLog(details, output);
        const lines = output.trimEnd().split("\n");
        const sha256 = digest(lines);
        assert.equal(lines.length, 1090);
        assert.equal(sha256, expectedHash);
        await clean();
        if (label !== "checks") console.log("SCAN_BENCH " + JSON.stringify({workload, label, program, round, ms, lines: lines.length, sha256}));
    }

    if (label !== "checks") {
        for (let round = 0; round < rounds; ++round) {
            await measure(round % 2 ? "rg" : "grep", round, label === "auto");
            await measure(round % 2 ? "grep" : "rg", round, label === "auto");
        }
        return;
    }
    assert.ok(runtime);
    const alias = "/trees/edit/credential-link";
    symlinkSync("/dev/pilot-scan/broker", alias);
    try {
        const errors: unknown[] = [];
        const mounts = await prepareHostCredentialIpc({
            runtimeDirectory: "/run/user/1000", environment: {TEST_SOCKET: alias},
            ipc: {unixSockets: [{id: "direct", path: "/dev/pilot-scan/broker"}, {id: "alias", environment: "TEST_SOCKET"}]},
            onError: error => errors.push(error),
        });
        assert.deepEqual(mounts, []);
        assert.equal(errors.length, 2);
        for (const error of errors) assert.match(String(error), /private filesystem service/);
    } finally {
        rmSync(alias);
    }
    const find = "find /trees -xdev -maxdepth 2 -path /trees/large/p1 -print -quit";
    assert.equal((await run(find)).output, "/trees/large/p1\n");
    const file = "/trees/edit/scan-count";
    try {
        await run('/usr/bin/grep -qF pilot large/p1/package.json && echo once >> ' + file +
            '; test ! -e /dev/pilot-scan || exit 91; exit 23', false, 23);
        assert.equal(readFileSync(file, "utf8"), "once\n");
    } finally {
        rmSync(file, {force: true});
    }
    await clean();
    const probe = 'grep -rF -- \'"name": "pilot"\' large/p1/package.json';
    const expected = (await run(probe, true)).output;
    assert.match(expected, /"name": "pilot"/);
    // Interactive write and mapped writeback defaults cannot widen a search.
    for (const area of [PolicyArea.fs_write, PolicyArea.fs_mmap_paths]) {
        runtime.policyRuntime.setDefaultResponse(area, PolicyFallbackResponse.ask_user);
    }
    try {
        assert.equal((await run(probe, true)).output, expected);
    } finally {
        for (const area of [PolicyArea.fs_write, PolicyArea.fs_mmap_paths]) {
            runtime.policyRuntime.setDefaultResponse(area, PolicyFallbackResponse.deny);
        }
    }
    await clean();
    // At spawn the real controller is already live. Revoke a retained
    // handle, check a fresh open and restore access before the shell starts.
    checkGrant = source => {
        const path = source + "/p1/package.json";
        const fd = openSync(path, "r");
        const read = () => readSync(fd, Buffer.alloc(1), 0, 1, 0);
        const grant = (value: PolicyFallbackResponse) => runtime.policyRuntime.setDefaultResponse(PolicyArea.fs_read, value);
        try {
            assert.equal(read(), 1);
            grant(PolicyFallbackResponse.deny);
            assert.throws(read, {code: "EACCES"});
            assert.throws(() => readFileSync(path), {code: "EACCES"});
            grant(PolicyFallbackResponse.allow);
            assert.equal(read(), 1);
        } finally {
            closeSync(fd);
        }
    };
    try {
        assert.ok((await run(probe, true)).output.includes(expected.trim()));
    } finally {
        checkGrant = undefined;
    }
    await clean();
    const client = createRequire(import.meta.url)("/usr/local/lib/pilot/scan-client.node");
    // Drop the socket, pin and controller without running any client cleanup.
    const abrupt = spawnSync(process.execPath, ["-e", `
        const client = require("/usr/local/lib/pilot/scan-client.node");
        if (!client.acquire()) process.exit(1);
        process.kill(process.pid, "SIGKILL");
    `], {timeout: 15_000, stdio: "ignore"});
    assert.equal(abrupt.signal, "SIGKILL");
    await clean();
    const leases: number[] = [];
    try {
        for (let i = 0; i < 16; ++i) leases.push(client.acquire().fd);
        assert.equal(client.acquire(), null);
        assert.equal((await run(probe)).output, expected);
    } finally {
        for (const fd of leases) client.release(fd);
    }
    await clean();
    const create = TlsCertificateAuthority.create;
    const change = mock.method(TlsCertificateAuthority, "create", () => {
        assert.match(readFileSync("/proc/self/mountinfo", "utf8"), / - pilot_ro \/trees\/large ro/);
        runtime.policyRuntime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.deny);
        return create();
    });
    try {
        const denied = await run(probe, false, 2);
        assert.match(denied.output, /FS_READ/);
        assert.doesNotMatch(denied.output, /"name": "pilot"/);
        assert.equal(change.mock.callCount(), 1);
    } finally {
        change.mock.restore();
        runtime.policyRuntime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
    }
    await clean();
    await run("rg --no-config -F -- missing-needle-7b6 large/p1/package.json", true, 1);
    await clean();
    await assert.rejects(execute(searches.grep, AbortSignal.abort()), /abort/i);
    assert.deepEqual(launches, []);
    await clean();

    const cancel = new AbortController();
    let partial: unknown;
    await assert.rejects(execute(searches.grep, AbortSignal.any([cancel.signal, AbortSignal.timeout(60_000)]), update => {
        if (update.details && typeof update.details === "object" && "fullOutputPath" in update.details) partial = update.details;
        if (update.content.some(item => item.type === "text" && item.text.includes("NetworkDecision"))) cancel.abort();
    }), /abort/i);
    assert.ok(cancel.signal.aborted);
    assert.deepEqual(launches, [true]);
    if (partial) consumeLog(partial);
    await clean();
    await measure("grep", 0, true);
}

const clean = checkpoint();
try {
    if (label === "raw") {
        await exercise(createBashToolDefinition(cwd));
    } else {
        const defaults = {...initialPolicyDefaults};
        for (const area of POLICY_AREAS) defaults[area] = PolicyFallbackResponse.deny;
        defaults.fs_read = PolicyFallbackResponse.allow;
        if (workload !== "frozen") {
            defaults.fs_write = initialPolicyDefaults.fs_write;
            defaults.fs_mmap_paths = initialPolicyDefaults.fs_mmap_paths;
        }
        const db = SqliteDatabase.open(":memory:");
        if (workload === "dirty") seedDirtyPolicies(db);
        if (label === "checks") {
            const accessType = PolicyAccessType.FS_WRITE;
            new PolicyDao(db).upsertPolicies([{pattern: "/trees/edit", info: {[accessType]: {
                accessType, status: PolicyResponse.ALLOWED, lifetime: PolicyLifetime.LOCAL, reason: "Guest fixture",
            }}}, ...["/usr", "/etc"].map(pattern => ({pattern, info: {[PolicyAccessType.FS_READ]: {
                accessType: PolicyAccessType.FS_READ, status: PolicyResponse.ALLOWED, lifetime: PolicyLifetime.LOCAL,
                reason: "Keep shell and loader usable while revoking repository reads",
            }}}))]);
        }
        const runtime = new PilotSessionRuntime(ctx, {
            openDatabase: () => db,
            policyDefaultsStore: {load: () => defaults, save: () => assert.fail("Unexpected policy save")},
            credentialIpcConfigStore: {load: () => ({unixSockets: []})},
            onHumanPolicyWaitChange(active) {if (active) assert.fail("Unexpected policy prompt");},
        });
        try {
            let bash: ToolDefinition | undefined;
            new BashTool({registerTool(tool: ToolDefinition) {bash = tool;}} as ExtensionAPI,
                () => runtime, new ToolDisplayRows()).register();
            assert.ok(bash && bash.name === "bash" && runtime.fullNetworkInspection);
            await runtime.start();
            await exercise(bash, runtime);
        } finally {
            await runtime.close();
        }
    }
} finally {
    observer.mock.restore();
    await clean();
}
console.log("PASS scan " + label + " " + workload);
