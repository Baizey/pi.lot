import assert from "node:assert/strict";
import {AsyncLocalStorage} from "node:async_hooks";
import {
    type NativeFuseMountContext, type NativeFuseMountOptions, withNativeFuseFilesystem as withFuse,
} from "../../src/policy/path/native/native-fuse-runner.js";
import {
    type WorkerBindMount, workerBindMountArguments as bind,
} from "../../src/policy/network/worker/WorkerRuntimeResource.js";
import {withController} from "./controller.js";

export {applyWorkerResourceEnvironment} from "../../src/policy/network/worker/WorkerRuntimeResource.js";

// The index is chosen by the trusted harness and scoped to one execute call.
// No command argument, environment variable or workspace file supplies a path.
type Selection = number | "edit" | undefined;
const selected = new AsyncLocalStorage<Selection>();
const active = new AsyncLocalStorage<WorkerBindMount>();

export function testMount<T>(index: Selection, run: () => Promise<T>) {
    return selected.run(index, run);
}

export async function withNativeFuseFilesystem<T>(
    options: NativeFuseMountOptions, run: (context: NativeFuseMountContext) => Promise<T>,
): Promise<T> {
    const index = selected.getStore();
    if (index === undefined) return withFuse(options, run);
    assert.equal(options.cwd, "/trees");
    const edit = index === "edit";
    assert.ok(edit || (Number.isInteger(index) && index >= 10 && index <= 23));
    return withController(edit ? 75 : index, options, (signal, source) => {
        const mount = {source, destination: edit ? "/trees/edit" : "/trees", readOnly: !edit};
        return withFuse({...options, signal}, context => active.run(mount, () => run(context)));
    }, edit ? "edit" : "read");
}

export function workerBindMountArguments(mounts: readonly WorkerBindMount[]) {
    const mount = active.getStore();
    return bind(mount ? [mount, ...mounts] : mounts);
}

// Check the actual command namespace before timing. A failed bind must never
// turn into a plausible-looking stock sample.
export function workerCheck(device: "hybrid" | "none" | "edit") {
    const edit = device === "edit";
    return `
        for fd in 3 {100..227}; do [[ ! -L /proc/self/fd/$fd ]] || exit 90; done
        root_fuse=0
        view=none
        while read -r id pid dev root where flags tail; do
            if [[ "$where" == / && " $tail " == *" - fuse"* ]]; then root_fuse=1; fi
            if [[ "$where" == /trees || "$where" == /trees/edit ]]; then
                [[ "$where" == ${edit ? "/trees/edit" : "/trees"} ]] || exit 95
                [[ "$view" == none && "$root" == / && " $tail " == *" - ${edit ? "pilot_edit" : "pilot_ro"} "* ]] || exit 91
                for flag in ${edit ? "rw" : "ro"} noexec nodev nosuid; do
                    [[ ",$flags," == *",$flag,"* ]] || exit 92
                done
                view=$dev
            fi
        done < /proc/self/mountinfo
        [[ "$PWD" == /trees && "$root_fuse" == 1 ]] || exit 93
        ${device !== "none" ? '[[ "$view" =~ ^[0-9]+:[0-9]+$ ]]' : '[[ "$view" == none ]]'} || exit 94
        echo "VIEW_CHECK $view"
    `;
}
