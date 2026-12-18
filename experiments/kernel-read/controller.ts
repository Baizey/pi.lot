import {acquire, transport, type ViewMode} from "./lease.js";
import {withKernelController} from "../../src/policy/path/native/KernelController.js";
import type {NativeFuseMountOptions} from "../../src/policy/path/native/native-fuse-runner.js";

export async function withController<T>(
    index: number,
    options: NativeFuseMountOptions,
    run: (signal: AbortSignal, source: string) => Promise<T>,
    mode: ViewMode = "read",
): Promise<T> {
    options.signal?.throwIfAborted();
    const lease = acquire(index, mode);
    try {
        if (mode === "edit") transport.enable(lease.fd);
        return await withKernelController(transport, lease.fd, options, signal => run(signal, lease.source));
    } finally {
        await lease.releaseAfterWorker();
    }
}
