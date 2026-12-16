import assert from "node:assert/strict";
import {AsyncLocalStorage} from "node:async_hooks";
import {
    type NativeFuseMountContext, type NativeFuseMountOptions, withNativeFuseFilesystem as withFuse,
} from "../../src/policy/path/native/native-fuse-runner.js";
import {
    type WorkerBindMount, workerBindMountArguments as bind,
} from "../../src/policy/network/worker/WorkerRuntimeResource.js";
import {withController} from "./controller.js";
import {protectedMemoryDirectory} from "../../src/policy/path/MemoryAccess.js";
import {PolicyAccessType, PolicyResponse} from "../../src/policy/types.js";
import type {NativeFilesystemPolicyView} from "../../src/policy/path/native/NativeFilesystemPolicyView.js";

export {applyWorkerResourceEnvironment} from "../../src/policy/network/worker/WorkerRuntimeResource.js";

// The index is chosen by the trusted harness and scoped to one execute call.
// No command argument, environment variable or workspace file supplies a path.
type Selection = number | "edit" | "mixed" | undefined;
const selected = new AsyncLocalStorage<{index: Selection}>();
const active = new AsyncLocalStorage<WorkerBindMount>();
const workers = new Set<number>();
const corpus = "/trees/large";

// Only edit views participate in the kernel name reservations. This guest
// has one writable tree. Keep every other route, including raw Pi and a
// possible mixed-to-FUSE fallback, out of it through complete teardown.
let calls = 0;
let editing = false;
export async function testMount<T>(index: Selection, run: () => Promise<T>) {
    const edit = index === "edit";
    if (calls && editing !== edit) throw new Error("Incompatible guest workspace access");
    editing = edit;
    calls++;
    try {
        return await selected.run({index}, run);
    } finally {
        calls--;
    }
}

// Only this frozen, link-free input is eligible for a mixed worker. A write
// grant, an unresolved decision or any nested policy keeps the entire call
// on stock FUSE. This is a compatibility check, never an authorization.
function readOnlyCorpus(view: NativeFilesystemPolicyView) {
    const {FS_READ, FS_WRITE, FS_MMAP} = PolicyAccessType;
    const {ALLOWED, DENIED} = PolicyResponse;
    const memory = protectedMemoryDirectory();
    if (memory === "/" || memory === corpus || memory.startsWith(corpus + "/") ||
        corpus.startsWith(memory + "/")) return false;
    if (view.currentPolicyResult(corpus, FS_READ)?.matchedStatus !== ALLOWED ||
        view.currentPolicyResult(corpus, FS_WRITE)?.matchedStatus !== DENIED ||
        view.currentPolicyResult(corpus, FS_MMAP)?.matchedStatus !== DENIED) return false;
    return [view.baseSnapshot(), view.onceSnapshot()].every(snapshot => snapshot.layers.every(
        layer => layer.policies.every(policy => !policy.pattern.startsWith(corpus + "/")),
    ));
}

export async function withNativeFuseFilesystem<T>(
    options: NativeFuseMountOptions, run: (context: NativeFuseMountContext) => Promise<T>,
): Promise<T> {
    const selection = selected.getStore();
    assert.ok(selection && calls && editing === (selection.index === "edit"), "Untracked guest worker");
    const {index} = selection;
    if (index === undefined) return withFuse(options, run);
    assert.equal(options.cwd, "/trees");
    const edit = index === "edit";
    const mixed = index === "mixed";
    assert.ok(edit || mixed || (Number.isInteger(index) && index >= 10 && index <= 23));
    if (mixed && !readOnlyCorpus(options.policyView)) return withFuse(options, run);
    // Keep distinct controller slots for concurrent workers. The broker
    // independently enforces the limit across all kinds of test view.
    let slot = 75;
    if (typeof index === "number") slot = index;
    else while (workers.has(slot)) slot++;
    assert.ok(slot < 91 && !workers.has(slot));
    workers.add(slot);
    // The frozen corpus is a separate input. Keep all general workspace
    // operations on one FUSE mount, including moves between directories.
    try {
        return await withController(slot, options, (signal, source) => {
            const mount = mixed ? {source: source + "/large", destination: corpus, readOnly: true} :
                {source, destination: edit ? "/trees/edit" : "/trees", readOnly: !edit};
            return withFuse({...options, signal}, context => active.run(mount, () => run(context)));
        }, edit ? "edit" : "read");
    } finally {
        workers.delete(slot);
    }
}

export function workerBindMountArguments(mounts: readonly WorkerBindMount[]) {
    const mount = active.getStore();
    // The FUSE daemon also sees the guest broker namespace. Always hide
    // staging paths, even when only a different worker has a kernel view.
    return [...bind(mount ? [mount, ...mounts] : mounts), "--tmpfs", "/mnt", "--remount-ro", "/mnt"];
}

// Check the actual command namespace before timing. A failed bind must never
// turn into a plausible-looking stock sample.
export function workerCheck(device: "hybrid" | "none" | "edit" | "mixed") {
    const edit = device === "edit";
    const mixed = device === "mixed";
    return `
        for fd in 3 {100..227}; do [[ ! -L /proc/self/fd/$fd ]] || exit 90; done
        root_fuse=0
        staging_hidden=0
        view=none
        while read -r id pid dev root where flags tail; do
            if [[ "$where" == / && " $tail " == *" - fuse"* ]]; then root_fuse=1; fi
            if [[ "$where" == /mnt && ",$flags," == *,ro,* && " $tail " == *" - tmpfs "* ]]; then staging_hidden=1; fi
            if [[ "$where" == /trees || "$where" == /trees/* ]]; then
                [[ "$where" == ${edit ? "/trees/edit" : mixed ? "/trees/large" : "/trees"} ]] || exit 95
                [[ "$view" == none && "$root" == ${mixed ? "/large" : "/"} && " $tail " == *" - ${edit ? "pilot_edit" : "pilot_ro"} "* ]] || exit 91
                for flag in ${edit ? "rw" : "ro"} noexec nodev nosuid; do
                    [[ ",$flags," == *",$flag,"* ]] || exit 92
                done
                view=$dev
            fi
        done < /proc/self/mountinfo
        [[ "$PWD" == /trees && "$root_fuse" == 1 && "$staging_hidden" == 1 ]] || exit 93
        compgen -G '/mnt/pilot-*' >/dev/null && exit 97
        ${device !== "none" ? '[[ "$view" =~ ^[0-9]+:[0-9]+$ ]]' : '[[ "$view" == none ]]'} || exit 94
        echo "VIEW_CHECK $view"
    `;
}
