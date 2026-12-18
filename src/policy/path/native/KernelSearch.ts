import {lstatSync, readFileSync, statfsSync} from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {PolicyAccessType, PolicyResponse} from "../../types.js";
import type {WorkerBindMount} from "../../network/worker/WorkerRuntimeResource.js";
import {protectedMemoryDirectory} from "../MemoryAccess.js";
import {withKernelController, type KernelTransport} from "./KernelController.js";
import type {NativeFilesystemPolicyView} from "./NativeFilesystemPolicyView.js";
import type {NativeFuseMountOptions} from "./native-fuse-runner.js";

const service = "/dev/pilot-scan";
const clientPath = "/usr/local/lib/pilot/scan-client.node";

interface ScanClient extends KernelTransport {
    acquire(): {fd: number, slot: number} | null;
    release(fd: number): void;
}

// This is only a workload filter. It never grants access, chooses a mount
// source or rewrites the shell command. Accept a single literal invocation.
// Everything outside this grammar (including expansions) uses ordinary FUSE.
function words(command: string): string[] | undefined {
    if (command.length > 4096 || /[^ -~]|''|""/.test(command)) return;
    const tokens: string[] = [];
    let word = "";
    let quote = "";
    for (const ch of command) {
        if (quote) {
            if (ch === quote) quote = "";
            else if (quote === '"' && (ch === "$" || ch === "\\" || ch === "`")) return;
            else word += ch;
        } else if (ch === " ") {
            if (word) tokens.push(word);
            word = "";
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (/[a-zA-Z0-9_.,:/@%+=-]/.test(ch)) {
            word += ch;
        } else return;
    }
    if (quote) return;
    if (word) tokens.push(word);
    return tokens;
}

export function searchTarget(command: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
    if (!/^(?:\/usr\/bin\/)?(?:grep|rg) /.test(command)) return;
    if (Object.keys(env).some(name =>
        /^(?:BASH_FUNC_|LD_|BASH_ENV$|ENV$|BASHOPTS$|SHELLOPTS$|GREP_OPTIONS$|RIPGREP_CONFIG_PATH$)/.test(name))) return;
    const args = words(command);
    if (!args) return;
    const program = args.shift()!;
    if (!program.startsWith("/") && env.PATH?.split(":", 1)[0] !== "/usr/bin") return;
    const grep = path.basename(program) === "grep";
    let recursive = !grep;
    while (args[0]?.startsWith("-")) {
        const option = args.shift()!;
        if (option === "--") break;
        if (grep) {
            if (/^-[riFnHhIlcwvsq]+$/.test(option)) recursive ||= option.includes("r");
            else if (option === "--recursive") recursive = true;
            else if (!/^--(?:include|exclude|exclude-dir)=.+$/.test(option)) return;
        } else if (option === "--threads") {
            if (!/^[1-9][0-9]*$/.test(args.shift() ?? "")) return;
        } else if (option === "--color") {
            if (args.shift() !== "never") return;
        } else if (option === "-g" || option === "--glob") {
            if (!args.shift()) return;
        } else if (!/^(-[iFnHlwcvsq]+|--(?:no-config|hidden|no-ignore|no-heading|no-line-number|no-filename))$/.test(option)) return;
    }
    if (!recursive || !args[0] || args.length > 2 || args[1]?.startsWith("-")) return;
    const input = args[1] ?? ".";
    if (input.split("/").includes("..")) return;
    return path.resolve(cwd, input);
}

// Only frozen inputs qualify. A write grant, an unresolved decision
// or any nested policy keeps that input on FUSE. Live kernel checks still
// authorize each open, read and fault independently.
export function readOnlyInput(view: NativeFilesystemPolicyView, root: string) {
    const {FS_READ, FS_WRITE, FS_MMAP} = PolicyAccessType;
    const {ALLOWED, DENIED} = PolicyResponse;
    const memory = protectedMemoryDirectory();
    if (memory === "/" || memory === root || memory.startsWith(root + "/") ||
        root.startsWith(memory + "/")) return false;
    if (view.currentPolicyResult(root, FS_READ)?.matchedStatus !== ALLOWED ||
        view.currentPolicyResult(root, FS_WRITE)?.matchedStatus !== DENIED ||
        view.currentPolicyResult(root, FS_MMAP)?.matchedStatus !== DENIED) return false;
    return [view.baseSnapshot(), view.onceSnapshot()].every(snapshot => snapshot.layers.every(
        layer => layer.policies.every(policy => !policy.pattern.startsWith(root + "/")),
    ));
}

function trusted(name: string, directory = false): boolean {
    try {
        const st = lstatSync(name, {throwIfNoEntry: false});
        return !!st && st.uid === 0 && !(st.mode & 0o022) &&
            (directory ? st.isDirectory() : st.isFile() && st.nlink === 1);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
        throw error;
    }
}

// No extension setting, environment variable or workspace file can name
// an addon, broker or input tree. Ordinary installations need none of them.
function provisionedRoot(): string | undefined {
    try {
        if (!trusted("/dev", true) || !trusted(service, true) || !trusted(service + "/root")) return;
        const socket = lstatSync(service + "/broker", {throwIfNoEntry: false});
        if (!socket?.isSocket() || socket.uid !== process.getuid?.()) return;
        const root = readFileSync(service + "/root", "utf8");
        if (/^\/[a-zA-Z0-9_./-]+$/.test(root) && path.resolve(root) === root && root !== "/") return root;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EACCES") throw error;
    }
}

function scanClient(): ScanClient | undefined {
    if (!["/usr", "/usr/local", "/usr/local/lib", "/usr/local/lib/pilot"].every(dir => trusted(dir, true)) ||
        !trusted(clientPath)) return;
    try {
        return createRequire(clientPath)(clientPath);
    } catch (error) {
        // The addon is optional, and no controller has been acquired yet.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ERR_DLOPEN_FAILED" && code !== "MODULE_NOT_FOUND") throw error;
    }
}

function overlaps(a: string, b: string) {
    return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export type KernelSearchMount = (mounts: readonly WorkerBindMount[]) => WorkerBindMount | undefined;

function executableAllowed(view: NativeFilesystemPolicyView, executable: string): boolean {
    if (view.currentPolicyResult(executable, PolicyAccessType.FS_READ)?.matchedStatus !== PolicyResponse.ALLOWED ||
        !trusted("/usr", true) || !trusted("/usr/bin", true)) return false;
    const st = lstatSync(executable, {throwIfNoEntry: false});
    return !!st && st.isFile() && st.uid === 0 && !(st.mode & 0o7022) && !!(st.mode & 0o001);
}

// Recheck just before building bubblewrap arguments, after async network setup.
// A restarted service must never substitute a different tree or a bare bind.
function verifiedMount(view: NativeFilesystemPolicyView, root: string, source: string, executable: string): KernelSearchMount {
    return mounts => {
        if (mounts.some(m => overlaps(m.destination, root) || overlaps(m.destination, executable)) ||
            !readOnlyInput(view, root) || !executableAllowed(view, executable)) return;
        const entry = readFileSync("/proc/self/mountinfo", "utf8").split("\n")
            .find(line => line.split(" ", 5)[4] === source);
        const flags = entry?.split(" ")[5]?.split(",");
        if (provisionedRoot() !== root || !entry?.includes(" - pilot_ro " + root + " ") ||
            !["ro", "noexec", "nosuid", "nodev"].every(flag => flags?.includes(flag)) ||
            statfsSync(source).type !== 0x50494c54) {
            throw new Error("Unverified kernel search mount");
        }
        return {source, destination: root, readOnly: true};
    };
}

export async function withKernelSearch<T>(
    options: NativeFuseMountOptions, command: string, env: NodeJS.ProcessEnv,
    run: (signal?: AbortSignal, mount?: KernelSearchMount) => Promise<T>,
): Promise<T> {
    options.signal?.throwIfAborted();
    const target = process.platform === "linux" && searchTarget(command, options.cwd, env);
    if (!target) return run(options.signal);
    const root = provisionedRoot();
    const executable = "/usr/bin/" + path.basename(command.slice(0, command.indexOf(" ")));
    if (!root || !(target === root || target.startsWith(root + "/")) ||
        !readOnlyInput(options.policyView, root) || !executableAllowed(options.policyView, executable)) return run(options.signal);
    const client = scanClient();
    if (!client) return run(options.signal);
    const lease = client.acquire();
    if (!lease) return run(options.signal);
    try {
        const mount = verifiedMount(options.policyView, root, service + "/view-" + lease.slot, executable);
        return await withKernelController(client, lease.fd, options, signal => run(signal, mount));
    } finally {
        client.release(lease.fd);
    }
}
