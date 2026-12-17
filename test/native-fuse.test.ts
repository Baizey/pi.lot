import assert from "node:assert/strict";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {QueuedPolicyApproval, PolicyChoice} from "../src/policy/PolicyDecisionFlow.js";
import {scriptedPolicyApproval} from "./fixtures/QueuedPolicyApproval.js";
import PolicyRuntime from "../src/policy/PolicyRuntime.js";
import {
    PolicyAccessType,
    PolicyArea,
    PolicyFallbackResponse,
    PolicyLifetime,
    PolicyResponse,
} from "../src/policy/types.js";
import {runNativeFuseSandboxedCommand} from "../src/policy/path/native/native-fuse-runner.js";
import {ManagedChildProcess, type ManagedChildProcessOptions} from "../src/runtime/ManagedChildProcess.js";
import type {PolicyDaoInterface} from "../src/storage/PolicyDao.js";
import {RevocableReadPolicy} from "./fixtures/RevocableReadPolicy.js";

const AGENT = "native-fuse-test";

function policyDao(): PolicyDaoInterface {
    return {
        initializeSchema() {
        },
        loadPolicies: () => [],
        upsertPolicies() {
        },
        deletePolicy() {
        },
    };
}

function decisionFlow(choices: PolicyChoice[] = []): QueuedPolicyApproval {
    let index = 0;
    return scriptedPolicyApproval(() => {
        const choice = choices[index++];
        assert.ok(choice, "Unexpected native FUSE policy request");
        return choice;
    });
}

function allowingRuntime(flow: QueuedPolicyApproval = decisionFlow()): PolicyRuntime {
    const runtime = new PolicyRuntime(AGENT, policyDao(), flow);
    runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.allow);
    return runtime;
}

test("native FUSE preserves the complete writable filesystem contract", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-parity-"));
    const directory = path.join(workspace, "directory");
    const file = path.join(directory, "file.txt");
    const movedLink = path.join(directory, "moved-link.txt");
    const fifo = path.join(directory, "pipe");
    const runtime = allowingRuntime();
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    let stdout = "";

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: [
                "/bin/bash",
                "-c",
                [
                    `mkdir ${shellQuote(directory)}`,
                    `printf 'abcdef' > ${shellQuote(file)}`,
                    `chmod 0640 ${shellQuote(file)}`,
                    `touch -m ${shellQuote(file)}`,
                    `setfattr --name=user.pi_lot --value=native ${shellQuote(file)}`,
                    `getfattr --name=user.pi_lot --only-values ${shellQuote(file)}`,
                    `setfattr --remove=user.pi_lot ${shellQuote(file)}`,
                    `mkfifo ${shellQuote(fifo)}`,
                    `ln ${shellQuote(file)} ${shellQuote(path.join(directory, "hard-link.txt"))}`,
                    `mv ${shellQuote(path.join(directory, "hard-link.txt"))} ${shellQuote(movedLink)}`,
                    `ln -s file.txt ${shellQuote(path.join(directory, "symbolic-link.txt"))}`,
                    `test "$(readlink ${shellQuote(path.join(directory, "symbolic-link.txt"))})" = file.txt`,
                    `python3 -c ${shellQuote("import os,sys; f=os.open(sys.argv[1],os.O_RDWR); os.ftruncate(f,3); os.fsync(f); os.close(f)")} ${shellQuote(file)}`,
                    `python3 -c ${shellQuote("import os,sys; f=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY); os.fsync(f); os.close(f)")} ${shellQuote(directory)}`,
                    `cat ${shellQuote(file)}`,
                    `rm ${shellQuote(path.join(directory, "symbolic-link.txt"))} ${shellQuote(movedLink)} ${shellQuote(fifo)} ${shellQuote(file)}`,
                    `rmdir ${shellQuote(directory)}`,
                ].join(" && "),
            ],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
            onStdout: (data) => {
                stdout += data;
            },
        });

        assert.equal(result.exitCode, 0);
        assert.equal(result.signal, null);
        assert.match(stdout, /native/);
        assert.match(stdout, /abc/);
        assert.equal(existsSync(directory), false);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE resolves a write miss through PolicyRuntime before creating the file", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-miss-"));
    const target = path.join(workspace, "approved.txt");
    const choice: PolicyChoice = {
        uri: target,
        accessType: PolicyAccessType.FS_WRITE,
        lifetime: PolicyLifetime.ONCE,
        status: PolicyResponse.ALLOWED,
        reason: "native write approval test",
    };
    const runtime = new PolicyRuntime(AGENT, policyDao(), decisionFlow([choice]));
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["/bin/bash", "-c", `printf approved > ${shellQuote(target)}`],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
        });

        assert.equal(result.exitCode, 0);
        assert.equal(readFileSync(target, "utf8"), "approved");
        assert.equal(view.onceSnapshot().layers[0]!.policies[0]!.pattern, target);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE re-evaluates policy before writing an already-open descriptor", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-handle-"));
    const target = path.join(workspace, "open-handle.txt");
    const continuePath = path.join(workspace, "continue");
    const runtime = allowingRuntime();
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    let defaultChanged = false;

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: [
                "/bin/bash",
                "-c",
                `exec 3>${shellQuote(target)}; printf first >&3; echo FIRST_DONE; `
                + `while [ ! -e ${shellQuote(continuePath)} ]; do sleep 0.01; done; `
                + "if printf second >&3; then exit 90; fi",
            ],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
            onStdout: (data) => {
                if (defaultChanged || !data.toString().includes("FIRST_DONE")) return;
                runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.deny);
                writeFileSync(continuePath, "continue");
                defaultChanged = true;
            },
        });

        assert.equal(defaultChanged, true);
        assert.equal(result.exitCode, 0);
        assert.equal(readFileSync(target, "utf8"), "first");
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE authorizes and enumerates the current directory identity", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-readdir-identity-"));
    const directory = path.join(workspace, "directory");
    const moved = path.join(workspace, "moved");
    mkdirSync(directory);
    writeFileSync(path.join(directory, "stale.txt"), "stale");
    const runtime = allowingRuntime();
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    let replaced = false;
    let stdout = "";
    const script = [
        "import os,sys,time",
        "descriptor=os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)",
        "print('OPEN_DONE', flush=True)",
        "time.sleep(0.5)",
        "print(','.join(sorted(os.listdir(descriptor))), flush=True)",
        "os.close(descriptor)",
    ].join("\n");

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["python3", "-c", script, directory],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
            onStdout: (data) => {
                stdout += data;
                if (replaced || !stdout.includes("OPEN_DONE")) return;
                renameSync(directory, moved);
                mkdirSync(directory);
                writeFileSync(path.join(directory, "current.txt"), "current");
                replaced = true;
            },
        });

        assert.equal(result.exitCode, 0);
        assert.equal(replaced, true);
        assert.match(stdout, /current\.txt/);
        assert.doesNotMatch(stdout, /stale\.txt/);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE supports read-only shared mappings for opened and created files", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-mmap-"));
    const target = path.join(workspace, "existing.txt");
    const created = path.join(workspace, "created.txt");
    writeFileSync(target, "content");
    const runtime = allowingRuntime();
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    const script = [
        "import mmap,os,sys",
        "for name,flags in [(sys.argv[1],os.O_RDONLY),(sys.argv[2],os.O_RDONLY|os.O_CREAT|os.O_EXCL)]:",
        " descriptor=os.open(name,flags,0o600)",
        " if flags & os.O_CREAT:",
        "  writer=os.open(name,os.O_WRONLY)",
        "  assert os.write(writer,b'content') == 7",
        "  os.close(writer)",
        " for mode in [mmap.MAP_SHARED,mmap.MAP_PRIVATE]:",
        "  with mmap.mmap(descriptor,0,flags=mode,prot=mmap.PROT_READ) as mapping:",
        "   assert mapping[:] == b'content'",
        " with mmap.mmap(descriptor,0,flags=mmap.MAP_PRIVATE,prot=mmap.PROT_READ|mmap.PROT_WRITE) as mapping:",
        "  mapping[0]=ord('X')",
        " assert os.pread(descriptor,7,0) == b'content'",
        " os.close(descriptor)",

    ].join("\n");

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["python3", "-c", script, target, created],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
        });
        assert.equal(result.exitCode, 0);
        assert.equal(readFileSync(target, "utf8"), "content");
        assert.equal(readFileSync(created, "utf8"), "content");
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

for (const status of [PolicyResponse.ALLOWED, PolicyResponse.DENIED]) {
    test(`native FUSE resolves read approval before cached access: ${status}`, async () => {
        const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-read-approval-"));
        const target = path.join(workspace, "content.txt");
        const continuePath = path.join(workspace, "continue");
        writeFileSync(target, "content");
        let targetRequests = 0;
        const runtime = allowingRuntime(scriptedPolicyApproval((uri, accessType) => {
            assert.equal(accessType, PolicyAccessType.FS_READ);
            const isTarget = uri === target;
            if (isTarget) targetRequests++;
            // Constructing OSError can lazily read libc/Python locale resources.
            // Those runtime reads are not the target of this approval test.
            return {
                uri,
                accessType,
                lifetime: PolicyLifetime.ONCE,
                status: isTarget ? status : PolicyResponse.ALLOWED,
                reason: isTarget ? "read approval before cached access" : "incidental runtime read",
            };
        }));
        const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
        let defaultChanged = false;
        let stdout = "";
        let stderr = "";
        const decisionErrors: string[] = [];
        const script = [
            "import errno,mmap,os,sys,time",
            "print('READY',flush=True)",
            "while not os.path.exists(sys.argv[2]): time.sleep(0.01)",
            "try:",
            " descriptor=os.open(sys.argv[1],os.O_RDONLY)",
            "except OSError as error:",
            " assert sys.argv[3] == 'deny' and error.errno == errno.EACCES",
            "else:",
            " assert sys.argv[3] == 'allow'",
            " with mmap.mmap(descriptor,0,flags=mmap.MAP_SHARED,prot=mmap.PROT_READ) as mapping:",
            "  assert mapping[:] == b'content'",
            " assert os.read(descriptor,7) == b'content'",
            " os.close(descriptor)",
        ].join("\n");

        try {
            const result = await runNativeFuseSandboxedCommand({
                command: ["python3", "-c", script, target, continuePath,
                    status === PolicyResponse.ALLOWED ? "allow" : "deny"],
                cwd: workspace,
                policyView: view,
                timeoutSeconds: 20,
                onStdout: (data) => {
                    stdout += data;
                    if (defaultChanged || !stdout.includes("READY")) return;
                    runtime.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.ask_user);
                    defaultChanged = true;
                    writeFileSync(continuePath, "continue");
                },
                onStderr: (data) => { stderr += data; },
                onDecisionError: (error) => { decisionErrors.push(String(error)); },
            }).catch((cause: unknown) => {
                throw new Error(`Read approval ${status} failed: ${stderr}\n${decisionErrors.join("\n")}`, {cause});
            });
            assert.equal(defaultChanged, true);
            assert.equal(targetRequests, 1, "the target must receive exactly one explicit approval decision");
            assert.equal(result.exitCode, 0, `${stderr}\n${decisionErrors.join("\n")}`);
            assert.deepEqual(decisionErrors, []);
            const targetPolicy = view.onceSnapshot().layers[0]!.policies.find((policy) => policy.pattern === target);
            assert.equal(targetPolicy?.info[PolicyAccessType.FS_READ]?.status, status);
        } finally {
            view.close();
            rmSync(workspace, {recursive: true, force: true});
        }
    });
}

test("native FUSE retains cached reads after revocation but checks uncached reads and new opens", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-read-handle-"));
    const target = path.join(workspace, "open-handle.txt");
    const continuePath = path.join(workspace, "continue");
    // Keep the last page beyond readahead from the first page.
    writeFileSync(target, Buffer.alloc(8 * 1024 * 1024, "c"));
    const cachePolicy = new RevocableReadPolicy(allowingRuntime(), AGENT, target);
    const view = cachePolicy.createView();
    const denials: string[] = [];
    let revoked = false;
    let stdout = "";
    let stderr = "";
    const script = [
        "import errno,mmap,os,sys,time",
        "descriptor=os.open(sys.argv[1],os.O_RDONLY)",
        "assert os.read(descriptor,1) == b'c'",
        "mapping=mmap.mmap(descriptor,mmap.PAGESIZE,flags=mmap.MAP_SHARED,prot=mmap.PROT_READ)",
        "assert mapping[0] == ord('c')",
        "print('FIRST_DONE',flush=True)",
        "while not os.path.exists(sys.argv[2]): time.sleep(0.01)",
        "assert os.pread(descriptor,1,0) == b'c'",
        "assert mapping[0] == ord('c')",
        // Page-cache fill failures may surface as EIO; fresh opens must retain EACCES.
        "operations=[(lambda: os.pread(descriptor,1,8*1024*1024-1),(errno.EACCES,errno.EIO)),(lambda: os.open(sys.argv[1],os.O_RDONLY),(errno.EACCES,))]",
        "for operation,expected_errors in operations:",
        " try:",
        "  operation()",
        " except OSError as error:",
        "  assert error.errno in expected_errors, error",
        " else:",
        "  raise AssertionError('Uncached reads and new opens must check current policy')",
        "mapping.close()",
        "os.close(descriptor)",
    ].join("\n");

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["python3", "-c", script, target, continuePath],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
            onStdout: (data) => {
                stdout += data;
                if (revoked || !stdout.includes("FIRST_DONE")) return;
                cachePolicy.revoke();
                revoked = true;
                writeFileSync(continuePath, "continue");
            },
            onStderr: (data) => { stderr += data.toString(); },
            onPolicyDeny: (message) => denials.push(message),
        });

        assert.equal(revoked, true);
        assert.equal(result.exitCode, 0, `signal=${result.signal} stderr=${stderr}`);
        assert.ok(denials.some((message) => (
            message.includes(`The uri '${target}' had an attempted access of type FS_READ`)
            && message.includes("Revoke only the cache target")
        )), `Expected an explicit target read denial, got: ${denials.join("\n")}`);
    } finally {
        view.close();
        cachePolicy.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE preserves physical policy identity for final symlink-node mutations", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-symlink-policy-"));
    const target = path.join(workspace, "target.txt");
    const alias = path.join(workspace, "alias.txt");
    writeFileSync(target, "preserved");
    symlinkSync(target, alias);
    const denial: PolicyChoice = {
        uri: target,
        accessType: PolicyAccessType.FS_WRITE,
        lifetime: PolicyLifetime.SESSION,
        status: PolicyResponse.DENIED,
        reason: "deny physical symlink target",
    };
    const runtime = new PolicyRuntime(AGENT, policyDao(), decisionFlow([denial]));
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    await view.evaluate(target, PolicyAccessType.FS_WRITE);
    runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.allow);

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["/bin/bash", "-c", `if rm ${shellQuote(alias)}; then exit 91; fi`],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
        });

        assert.equal(result.exitCode, 0);
        assert.equal(lstatSync(alias).isSymbolicLink(), true);
        assert.equal(readFileSync(target, "utf8"), "preserved");
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE reports known policy denials with the standard message", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-denial-"));
    const target = path.join(workspace, "denied.txt");
    const runtime = new PolicyRuntime(AGENT, policyDao(), decisionFlow());
    runtime.setDefaultResponse(PolicyArea.fs_write, PolicyFallbackResponse.deny);
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
    const denials: string[] = [];

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["/bin/bash", "-c", `if printf denied > ${shellQuote(target)}; then exit 91; fi`],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
            onPolicyDeny: (message) => denials.push(message),
        });

        assert.equal(result.exitCode, 0);
        assert.equal(existsSync(target), false);
        assert.equal(denials.length > 0, true);
        assert.match(denials.join("\n"), /^ACCESS DENIED/m);
        assert.match(denials.join("\n"), /attempted access of type FS_WRITE/);
        assert.match(denials.join("\n"), /Policy resolution source: SYSTEM/);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

for (const stage of ["spawn", "ready byte"]) {
    test(`native FUSE aborts during mount startup at ${stage} and reaps the daemon`, async (t) => {
        const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-startup-"));
        t.after(() => rmSync(workspace, {recursive: true, force: true}));
        const runtime = new PolicyRuntime(AGENT, policyDao(), decisionFlow());
        const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});
        t.after(() => view.close());
        const controller = new AbortController();
        const spawn = ManagedChildProcess.spawn;
        let daemonPid: number | undefined;
        let directory: string | undefined;
        let abortedAt: number | undefined;
        let workerStarted = false;
        t.mock.method(ManagedChildProcess, "spawn", (options: ManagedChildProcessOptions) => {
            const child = spawn(options);
            if (options.name === "native FUSE sandbox worker") workerStarted = true;
            if (options.name === "native FUSE daemon") {
                daemonPid = child.pid;
                directory = options.arguments?.[1];
                const abort = () => {
                    abortedAt = performance.now();
                    controller.abort();
                };
                // At the ready byte, the mount is live but the runner hasn't observed it yet.
                if (stage === "spawn") abort();
                else child.readable(3)!.once("data", abort);
            }
            return child;
        });
        await assert.rejects(runNativeFuseSandboxedCommand({
            command: ["/bin/true"], cwd: workspace, policyView: view, signal: controller.signal,
        }), /aborted/);
        assert.ok(abortedAt && performance.now() - abortedAt < 2_000);
        assert.equal(workerStarted, false);
        assert.ok(daemonPid && directory);
        assert.equal(existsSync(`/proc/${daemonPid}`), false);
        assert.equal(existsSync(directory), false);
    });
}

test("native FUSE aborts a pending policy miss and leaves the filesystem unchanged", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-abort-"));
    const target = path.join(workspace, "pending.txt");
    const controller = new AbortController();
    let abortedAt: number | undefined;
    const pendingFlow: QueuedPolicyApproval = {
        resolveQueuedPolicy: (uri, access) => {
            assert.equal(uri, target);
            assert.equal(access, PolicyAccessType.FS_WRITE);
            setImmediate(() => {
                abortedAt = performance.now();
                controller.abort();
            });
            return new Promise(() => undefined);
        },
    };
    // This deliberately non-cooperative flow outlives source cancellation. Keep its real
    // watchdog short so the test process does not wait for the production 300-second deadline.
    const runtime = new PolicyRuntime(
        AGENT, policyDao(), pendingFlow, undefined, undefined, undefined,
        {userApprovalTimeoutMilliseconds: 1_000},
    );
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});

    try {
        await assert.rejects(
            runNativeFuseSandboxedCommand({
                command: ["/bin/bash", "-c", `printf pending > ${shellQuote(target)}`],
                cwd: workspace,
                policyView: view,
                signal: controller.signal,
                timeoutSeconds: 20,
            }),
            /aborted/,
        );
        assert.equal(existsSync(target), false);
        assert.ok(abortedAt && performance.now() - abortedAt < 2_000);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("concurrent native FUSE tool calls keep ONCE policy views isolated", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-concurrent-"));
    const target = path.join(workspace, "shared.txt");
    const choices: PolicyChoice[] = [
        {
            uri: target,
            accessType: PolicyAccessType.FS_WRITE,
            lifetime: PolicyLifetime.ONCE,
            status: PolicyResponse.DENIED,
            reason: "deny in the first tool call",
        },
        {
            uri: target,
            accessType: PolicyAccessType.FS_WRITE,
            lifetime: PolicyLifetime.ONCE,
            status: PolicyResponse.ALLOWED,
            reason: "allow in the second tool call",
        },
    ];
    const runtime = new PolicyRuntime(AGENT, policyDao(), decisionFlow(choices));
    const deniedView = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test-denied"});
    const allowedView = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test-allowed"});
    await deniedView.evaluate(target, PolicyAccessType.FS_WRITE);
    await allowedView.evaluate(target, PolicyAccessType.FS_WRITE);

    try {
        const [denied, allowed] = await Promise.all([
            runNativeFuseSandboxedCommand({
                command: ["/bin/bash", "-c", `if printf denied > ${shellQuote(target)}; then exit 91; fi`],
                cwd: workspace,
                policyView: deniedView,
                timeoutSeconds: 20,
            }),
            runNativeFuseSandboxedCommand({
                command: ["/bin/bash", "-c", `sleep 0.1; printf allowed > ${shellQuote(target)}`],
                cwd: workspace,
                policyView: allowedView,
                timeoutSeconds: 20,
            }),
        ]);

        assert.equal(denied.exitCode, 0);
        assert.equal(allowed.exitCode, 0);
        assert.equal(readFileSync(target, "utf8"), "allowed");
        assert.equal(deniedView.onceSnapshot().layers[0]!.policies[0]!.info[PolicyAccessType.FS_WRITE]?.status,
            PolicyResponse.DENIED);
        assert.equal(allowedView.onceSnapshot().layers[0]!.policies[0]!.info[PolicyAccessType.FS_WRITE]?.status,
            PolicyResponse.ALLOWED);
    } finally {
        deniedView.close();
        allowedView.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

test("native FUSE rejects absolute symbolic-link targets", async () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "pi-native-fuse-symlink-"));
    const target = path.join(workspace, "absolute-link");
    writeFileSync(path.join(workspace, "existing.txt"), "existing");
    const runtime = allowingRuntime();
    const view = runtime.beginNativeFilesystemToolCall(AGENT, {toolName: "native-fuse-test"});

    try {
        const result = await runNativeFuseSandboxedCommand({
            command: ["/bin/bash", "-c", `if ln -s /etc/hostname ${shellQuote(target)}; then exit 91; fi`],
            cwd: workspace,
            policyView: view,
            timeoutSeconds: 20,
        });

        assert.equal(result.exitCode, 0);
        assert.equal(existsSync(target), false);
        assert.equal(statSync(path.join(workspace, "existing.txt")).isFile(), true);
    } finally {
        view.close();
        rmSync(workspace, {recursive: true, force: true});
    }
});

function shellQuote(value: string): string {
    return `'${value.replaceAll("'", `'\\''`)}'`;
}
