import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {performance} from "node:perf_hooks";
import test, {type TestContext} from "node:test";
import {fileURLToPath} from "node:url";
import {NetworkDecision} from "../src/policy/network/network-queue-protocol.js";
import {runNetworkSandboxedCommand} from "../src/policy/network/NetworkSandbox.js";
import {TlsCertificateAuthority} from "../src/policy/network/TlsCertificateAuthority.js";
import {ManagedChildProcess, type ManagedChildProcessOptions} from "../src/runtime/ManagedChildProcess.js";
import {ApprovalWaitScope} from "../src/runtime/ApprovalWaitScope.js";

const stalledStages = [
    "network sandbox worker", "configure gateway links and addresses", "TCP gateway ingress", "network queue helper", "slirp4netns",
] as const;
type StalledStage = typeof stalledStages[number];
type Cancellation = "abort" | "timeout";
type IpCall = [pid: number, args: string, input: string];
const root = fileURLToPath(new URL("..", import.meta.url));

test("cancelling during asynchronous CA creation never launches a worker", async (t) => {
    const controller = new AbortController();
    const create = TlsCertificateAuthority.create;
    const generated = t.mock.method(TlsCertificateAuthority, "create", async () => {
        controller.abort();
        return create();
    });
    const spawn = t.mock.method(ManagedChildProcess, "spawn", () => assert.fail("unexpected worker"));
    await assert.rejects(runNetworkSandboxedCommand({
        command: ["/bin/true"],
        cwd: tmpdir(),
        globalIpv6Available: false,
        signal: controller.signal,
        authorizeHttpRequest: () => true,
        decide: () => NetworkDecision.DENY,
    }), /aborted/);
    assert.equal(generated.mock.callCount(), 1);
    assert.equal(spawn.mock.callCount(), 0);
});

for (const stage of stalledStages) {
    for (const cancellation of ["abort", "timeout"] as const) {
        test(`${cancellation} before ${stage} readiness cleans up`, async (t) => {
            await checkCancellation(t, stage, cancellation);
        });
    }
}

test("network runtime launches all three verified Rust helpers from this extension", async (t) => {
    await checkCancellation(t, "network queue helper", "abort");
});

for (const failure of ["delivery", "command", "last route"] as const) {
    test(`ip batch ${failure} failure stops setup before the worker can run`, async (t) => {
        const originalSpawn = ManagedChildProcess.spawn;
        const processes: ManagedChildProcess[] = [];
        let released = false;
        t.mock.method(ManagedChildProcess, "spawn", (options: ManagedChildProcessOptions) => {
            const worker = options.name === "network sandbox worker";
            const gateway = options.name === "configure gateway links and addresses";
            let script = 'read -r first && read -r second || exit 99; while read -r extra; do :; done; '
                + 'echo "Command failed -:2" >&2; exit 1';
            if (failure === "last route") {
                script = gateway ? "while read -r line; do :; done" : [
                    'while read -r line; do last="$line"; done',
                    'test "$last" = "route add ::/0 via fd42:7069::1 dev pi-work0" || exit 99',
                    'echo "Command failed -:6" >&2',
                    'exit 1',
                ].join("\n");
            }
            const child = originalSpawn({
                ...options,
                command: worker ? process.execPath : "/bin/sh",
                arguments: worker
                    ? ["-e", 'require("node:fs").writeSync(3, JSON.stringify({"child-pid":process.pid,"mnt-namespace":1})+"\\n");setInterval(() => {}, 1000);']
                    : ["-c", script],
            });
            processes.push(child);
            if (worker) {
                t.mock.method(child, "write", async (index: number) => {
                    if (index === 4) released = true;
                });
            } else if (failure === "delivery") {
                t.mock.method(child, "write", async () => { throw new Error("failed to write batch"); });
            }
            return child;
        });
        try {
            await assert.rejects(runNetworkSandboxedCommand({
                command: ["/bin/true"],
                cwd: tmpdir(),
                globalIpv6Available: false,
                timeoutSeconds: 10,
                decide: () => NetworkDecision.DENY,
            }), failure === "delivery" ? /failed to write batch/
                : failure === "last route" ? /configure worker links, addresses and routes failed: exit code 1.*Command failed -:6/
                : /configure gateway links and addresses failed: exit code 1.*Command failed -:2/);
            assert.equal(processes.length, failure === "last route" ? 3 : 2, "no later setup command may run after a partial batch");
            assert.equal(released, false);
            for (const child of processes) assert.ok(!child.pid || !isRunning(child.pid));
        } finally {
            for (const child of processes) child.terminate();
            await Promise.all(processes.map((child) => child.waitForExit()));
        }
    });
}

for (const cancellation of ["abort", "timeout"] as const) {
    test(`network execution preserves its remaining budget during approval and still supports ${cancellation}`, async (t) => {
        await checkCancellation(t, "network sandbox worker", cancellation, true);
    });
}

for (const stage of ["missing", "exit", "closed pipe", "ready"] as const) {
    const description = stage === "ready"
        ? "released worker forwards all binary stderr and cleans up"
        : `slirp4netns ${stage} reports startup diagnostics and cleans up`;
    test(description, async (t) => {
        const originalSpawn = ManagedChildProcess.spawn;
        const processes: ManagedChildProcess[] = [];
        let runtimeDirectory: string | undefined;
        t.mock.method(ManagedChildProcess, "spawn", (options: ManagedChildProcessOptions) => {
            let script: string | undefined;
            switch (options.name) {
                case "network sandbox worker": {
                    const resolver = options.arguments?.find((argument) => argument.includes("pilot-network-") && argument.endsWith("/resolv.conf"));
                    assert.ok(resolver);
                    runtimeDirectory = path.dirname(resolver);
                    script = 'const fs=require("node:fs");fs.writeSync(3, JSON.stringify({"child-pid":process.pid,"mnt-namespace":1})+"\\n");'
                        + 'fs.read(4,Buffer.alloc(1),0,1,null,(err,n)=>{if(err||n!==1)process.exit(1);process.stderr.write(Buffer.alloc(262144,255))});';
                    break;
                }
                case "TCP gateway ingress":
                    script = 'process.stdout.write("PI_TCP_GATEWAY\\t1\\tREADY\\t12345\\n");setInterval(() => {}, 1000);';
                    break;
                case "network queue helper":
                    script = 'process.stdout.write("PI_NETWORK_QUEUE\\t3\\tREADY\\n");setInterval(() => {}, 1000);';
                    break;
                case "slirp4netns":
                    if (stage === "ready") script = 'require("node:fs").writeSync(3,"1");setInterval(() => {}, 1000);';
                    else if (stage === "closed pipe") script = 'require("node:fs").closeSync(3);process.stderr.write("readiness unavailable\\n");setInterval(() => {}, 1000);';
                    else script = 'process.stderr.write("x".repeat(65536)+"slirp startup diagnostic\\n", () => process.exit(42));';
                    break;
                case "IPv6 readiness check":
                    script = 'process.stdout.write("tap0 inet6 fd00::1/64 scope global\\n");';
                    break;
            }
            const child = originalSpawn({
                ...options,
                command: options.name === "slirp4netns" && stage === "missing"
                    ? "/nonexistent/pilot-test-slirp4netns"
                    : script === undefined ? "/bin/sh" : process.execPath,
                arguments: script === undefined ? ["-c", "while IFS= read -r line; do :; done"] : ["-e", script],
            });
            processes.push(child);
            return child;
        });
        try {
            const stderr: Buffer[] = [];
            const running = runNetworkSandboxedCommand({
                command: ["/bin/true"],
                cwd: tmpdir(),
                globalIpv6Available: false,
                timeoutSeconds: 10,
                onStderr: (chunk) => stderr.push(chunk),
                decide: () => NetworkDecision.DENY,
            });
            if (stage === "ready") {
                assert.deepEqual(await running, {exitCode: 0, signal: null});
                assert.deepEqual(Buffer.concat(stderr), Buffer.alloc(262144, 255));
            } else if (stage === "exit") {
                await assert.rejects(running, (error: Error) => {
                    assert.match(error.message, /slirp4netns.*exit code 42.*slirp startup diagnostic/);
                    return error.message.length < 10_000;
                });
            } else {
                await assert.rejects(running, stage === "missing"
                    ? /slirp4netns.*ENOENT/ : /slirp4netns.*readiness.*readiness unavailable/);
            }
            assert.ok(runtimeDirectory);
            assert.equal(existsSync(runtimeDirectory), false);
            for (const child of processes) {
                assert.ok(!child.pid || !isRunning(child.pid), `process ${child.pid} remains alive`);
            }
        } finally {
            for (const child of processes) child.terminate();
            await Promise.all(processes.map((child) => child.waitForExit()));
        }
    });
}

async function checkCancellation(
    t: TestContext,
    stage: StalledStage,
    cancellation: Cancellation,
    approvalWait = false,
): Promise<void> {
    const originalSpawn = ManagedChildProcess.spawn;
    const processes: ManagedChildProcess[] = [];
    const workerPidOffset = 1_000_000;
    const namespaceTargets = new Set<number>();
    const ipCalls: IpCall[] = [];
    let gatewayPid: number | undefined;
    let runtimeDirectory: string | undefined;
    let stageStarted!: () => void;
    const stalled = new Promise<void>((resolve) => { stageStarted = resolve; });
    t.mock.method(ManagedChildProcess, "spawn", (options: ManagedChildProcessOptions) => {
        const directory = "build";
        const args = options.arguments ?? [];
        if (options.name === "network sandbox worker") {
            assert.equal(options.command, path.join(root, directory, "pi-exec-clean-native"));
        }
        if (options.name === "TCP gateway ingress" || options.name === "network queue helper") {
            const helper = options.name === "TCP gateway ingress" ? "pi-tcp-gateway-native" : "pi-network-queue-native";
            const executable = args.find((argument) => path.basename(argument) === helper);
            assert.equal(executable, path.join(root, directory, helper), `${options.name} must use the selected implementation`);
        }
        if (options.command === "/usr/bin/nsenter") {
            assert.ok(gatewayPid);
            assert.ok(args.includes(`--user=/proc/${gatewayPid}/ns/user`), "trusted helpers must retain gateway namespace authority");
            assert.equal(args.includes("--user"), false, "worker user namespaces must not select helper authority");
            assert.ok(args.includes("--preserve-credentials") && args.includes("--keep-caps"));
            const targetIndex = args.indexOf("--target");
            assert.ok(targetIndex >= 0);
            const networkPid = Number(args[targetIndex + 1]);
            assert.ok(networkPid === gatewayPid || networkPid === gatewayPid + workerPidOffset);
            assert.ok(args.includes(`--net=/proc/${networkPid}/ns/net`));
            assert.equal(args.includes("--net"), false, "automatic pidfd entry must not precede explicit user-namespace entry");
            namespaceTargets.add(networkPid);
            if (options.name === "network queue helper") {
                assert.equal(networkPid, gatewayPid + workerPidOffset, "worker helpers must still target the worker network");
            } else if (options.name === "TCP gateway ingress") {
                assert.equal(networkPid, gatewayPid);
            }
        }
        let script: string | undefined;
        switch (options.name) {
            case "network sandbox worker": {
                assert.equal(args.includes("--dev-bind"), false, "host devices must not bypass FUSE policy");
                const privateDev = args.indexOf("--dev");
                assert.ok(privateDev >= 0, "worker must receive a private device filesystem");
                assert.equal(args[privateDev + 1], "/dev");
                assert.ok(privateDev < args.indexOf("--ro-bind"), "explicit resource imports must overlay private /dev");
                assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL", "worker capability restrictions must remain intact");
                const resolver = args.find((argument) => argument.includes("pilot-network-") && argument.endsWith("/resolv.conf"));
                assert.ok(resolver);
                runtimeDirectory = path.dirname(resolver);
                script = stage === options.name
                    ? 'process.stderr.write("STALLED\\n");setInterval(() => {}, 1000);'
                    : `require("node:fs").writeSync(3, JSON.stringify({"child-pid":process.pid+${workerPidOffset},"mnt-namespace":1})+"\\n");`
                        + 'setInterval(() => {}, 1000);';
                break;
            }
            case "TCP gateway ingress":
                script = stage === options.name
                    ? 'process.stderr.write("STALLED\\n");setInterval(() => {}, 1000);'
                    : 'process.stdout.write("PI_TCP_GATEWAY\\t1\\tREADY\\t12345\\n");setInterval(() => {}, 1000);';
                break;
            case "network queue helper":
                script = stage === options.name
                    ? 'process.stderr.write("STALLED\\n");setInterval(() => {}, 1000);'
                    : 'process.stdout.write("PI_NETWORK_QUEUE\\t3\\tREADY\\n");setInterval(() => {}, 1000);';
                break;
            case "slirp4netns":
                script = 'process.stderr.write("STALLED\\n");setInterval(() => {}, 1000);';
                break;
            default:
                // Fake nsenter/ip/nft commands; never execute host namespace or firewall tools.
                if (stage === options.name) script = 'process.stderr.write("STALLED\\n");setInterval(() => {}, 1000);';
        }
        const ipIndex = args.indexOf("/usr/bin/ip");
        const child = originalSpawn({
            ...options,
            command: script === undefined ? "/bin/sh" : process.execPath,
            // Echo ip batches for verification and drain nft input.
            arguments: script !== undefined ? ["-e", script]
                : ipIndex >= 0 ? ["-c", 'while IFS= read -r line; do printf "%s\\n" "$line"; done']
                : ["-c", "while IFS= read -r line; do :; done"],
        });
        processes.push(child);
        if (ipIndex >= 0) {
            assert.equal(options.command, "/usr/bin/nsenter");
            const target = Number(args[args.indexOf("--target") + 1]);
            const call: IpCall = [target, args.slice(ipIndex + 1).join(" "), ""];
            ipCalls.push(call);
            child.stdout?.on("data", (chunk: Buffer) => { call[2] += chunk.toString(); });
        }
        if (options.name === "network sandbox worker") {
            assert.ok(child.pid);
            gatewayPid = child.pid;
        }
        if (options.name === stage) {
            child.stderr?.once("data", (data: Buffer) => {
                assert.match(data.toString(), /STALLED/);
                stageStarted();
            });
        }
        return child;
    });

    const controller = new AbortController();
    const realSetTimeout = setTimeout;
    const realClearTimeout = clearTimeout;
    let now = 0;
    const virtualTime = cancellation === "timeout" || approvalWait;
    if (virtualTime) {
        t.mock.timers.enable({apis: ["setTimeout"]});
        t.mock.method(performance, "now", () => now);
    }
    const advance = (milliseconds: number) => {
        now += milliseconds;
        t.mock.timers.tick(milliseconds);
    };
    const approvalWaitScope = new ApprovalWaitScope();
    let releaseApprovalWait: (() => void) | undefined;
    const running = runNetworkSandboxedCommand({
        command: ["/bin/true"],
        cwd: tmpdir(),
        globalIpv6Available: false,
        signal: controller.signal,
        timeoutSeconds: cancellation === "timeout" ? 4 : 10,
        approvalWaitScope,
        decide: () => NetworkDecision.DENY,
    });
    let finished = false;
    void running.then(() => { finished = true; }, () => { finished = true; });
    let deadline: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            stalled,
            running.then(() => { throw new Error("sandbox finished before stalled helper started"); }),
            new Promise<never>((_, reject) => {
                deadline = realSetTimeout(() => reject(new Error("sandbox did not reach helper startup")), 6000);
            }),
        ]);
        if (deadline) realClearTimeout(deadline);
        const cancelledAt = Date.now();
        if (approvalWait) {
            advance(1_000);
            releaseApprovalWait = approvalWaitScope.beginWait();
            advance(30_000);
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(finished, false, "approval waiting must not expire the worker budget");
            assert.ok(processes.every((child) => !child.pid || isRunning(child.pid)));
            if (cancellation === "abort") controller.abort();
            else {
                releaseApprovalWait();
                releaseApprovalWait = undefined;
                advance(2_999);
                await new Promise<void>((resolve) => setImmediate(resolve));
                assert.equal(finished, false, "resume must preserve the original remaining budget");
                advance(1);
            }
        } else if (cancellation === "abort") controller.abort();
        else advance(4000);
        await assert.rejects(Promise.race([
            running,
            new Promise<never>((_, reject) => {
                deadline = realSetTimeout(() => reject(new Error("sandbox cancellation remained pending")), 6000);
            }),
        ]), cancellation === "abort" ? /aborted/ : /timeout:4/);
        assert.ok(Date.now() - cancelledAt < 6000);
        assert.ok(runtimeDirectory);
        assert.equal(existsSync(runtimeDirectory), false, "runtime files should be removed");
        if (stage === "configure gateway links and addresses") {
            assert.deepEqual(namespaceTargets, new Set([gatewayPid]));
            assert.equal(ipCalls.length, 1, "no further setup after cancellation");
            const helper = processes[1];
            assert.ok(helper.pid && !isRunning(helper.pid), "the stalled ip batch survived cancellation");
        } else if (stage !== "network sandbox worker") {
            assert.ok(gatewayPid);
            assert.deepEqual(namespaceTargets, new Set([gatewayPid, gatewayPid + workerPidOffset]));
            assertIpSetup(ipCalls, gatewayPid, gatewayPid + workerPidOffset, stage !== "TCP gateway ingress");
        }
        const results = await Promise.all(processes.map((child) => child.waitForExit()));
        assert.ok(results.some((result) => result.signal === "SIGKILL"), "running helpers must be terminated");
        for (const child of processes) {
            assert.ok(!child.pid || !isRunning(child.pid), `process ${child.pid} remains alive`);
        }
    } finally {
        if (deadline) realClearTimeout(deadline);
        controller.abort();
        for (const child of processes) child.terminate();
        await Promise.all(processes.map((child) => child.waitForExit()));
        releaseApprovalWait?.();
        approvalWaitScope.close();
        if (virtualTime) t.mock.timers.reset();
    }
}

function assertIpSetup(calls: IpCall[], gatewayPid: number, workerPid: number, gatewayConfigured: boolean): void {
    const topology: IpCall[] = [
        [gatewayPid, "-batch -", `link add pi-gate0 type veth peer name pi-work0 netns ${workerPid}\n`
            + "link set lo up\naddress add 10.200.0.1/30 dev pi-gate0\n"
            + "address add fd42:7069::1/64 dev pi-gate0 nodad\nlink set pi-gate0 up\n"],
        [workerPid, "-batch -", "link set lo up\naddress add 10.200.0.2/30 dev pi-work0\n"
            + "address add fd42:7069::2/64 dev pi-work0 nodad\nlink set pi-work0 up\n"
            + "route add 0.0.0.0/0 via 10.200.0.1 dev pi-work0\n"
            + "route add ::/0 via fd42:7069::1 dev pi-work0\n"],
    ];
    if (gatewayConfigured) {
        const rule = "rule add priority 100 fwmark 0x50490006 table 100\n";
        topology.push(
            [gatewayPid, "-4 -batch -", rule + "route add local 0.0.0.0/0 dev lo table 100\n"],
            [gatewayPid, "-6 -batch -", rule + "route add local ::/0 dev lo table 100\n"],
        );
    }
    assert.deepEqual(calls, topology);
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}
