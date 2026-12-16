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
const selected = new AsyncLocalStorage<number | undefined>();
const active = new AsyncLocalStorage<string>();

export function testMount<T>(index: number | undefined, run: () => Promise<T>) {
    return selected.run(index, run);
}

export async function withNativeFuseFilesystem<T>(
    options: NativeFuseMountOptions, run: (context: NativeFuseMountContext) => Promise<T>,
): Promise<T> {
    const index = selected.getStore();
    if (index === undefined) return withFuse(options, run);
    assert.equal(options.cwd, "/trees");
    assert.ok(Number.isInteger(index) && index >= 10 && index <= 23);
    return withController(index, options, (signal, source) =>
        withFuse({...options, signal}, context => active.run(source, () => run(context))));
}

export function workerBindMountArguments(mounts: readonly WorkerBindMount[]) {
    const source = active.getStore();
    return bind(source ? [{source, destination: "/trees", readOnly: true}, ...mounts] : mounts);
}

// Check the actual command namespace before timing. A failed bind must never
// turn into a plausible-looking stock sample.
export function workerCheck(device: "hybrid" | "none") {
    return `
        for fd in 3 {100..227}; do [[ ! -L /proc/self/fd/$fd ]] || exit 90; done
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
        [[ "$PWD" == /trees && "$root_fuse" == 1 ]] || exit 93
        ${device === "hybrid" ? '[[ "$view" =~ ^[0-9]+:[0-9]+$ ]]' : '[[ "$view" == none ]]'} || exit 94
        echo "VIEW_CHECK $view"
    `;
}
