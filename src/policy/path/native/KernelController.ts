import {isUtf8} from "node:buffer";
import {writeSync} from "node:fs";
import {PassThrough, Writable} from "node:stream";
import {protectedMemoryDirectory} from "../MemoryAccess.js";
import {NativeFilesystemPolicyBridge} from "./NativeFilesystemPolicyBridge.js";
import {encodeNativeFilesystemPolicySnapshot} from "./NativeFilesystemPolicyProtocol.js";
import type {NativeFilesystemPolicySnapshot} from "./NativeFilesystemPolicyView.js";
import type {NativeFuseMountOptions} from "./native-fuse-runner.js";

export interface KernelTransport {
    watch(fd: number, callback: ((status: number, message: Buffer) => void) | null): void;
}

function publish(fd: number, bytes: Buffer): void {
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("Short kernel policy publication");
}

// The native watcher handles operation tickets and passes policy frames here.
function receive(transport: KernelTransport, fd: number, input: PassThrough, signal: AbortSignal, fail: (error: Error) => void) {
    transport.watch(fd, (status, event) => {
        if (signal.aborted) return;
        try {
            if (status < 0) throw new Error("Controller polling failed " + status);
            if (!isUtf8(event.subarray(40))) throw new Error("Unrepresentable kernel policy path");
            input.write(event);
        } catch (error) {
            fail(error as Error);
        }
    });
    return () => transport.watch(fd, null);
}

export async function withKernelController<T>(
    transport: KernelTransport,
    fd: number,
    options: NativeFuseMountOptions,
    run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const view = options.policyView;
    options.signal?.throwIfAborted();
    const input = new PassThrough();
    const output = new Writable({
        write(data: Buffer, _encoding, done) {
            if (abort.signal.aborted) return done(new Error("Kernel view closed"));
            try {
                publish(fd, data);
                done();
            } catch (error) {
                done(error as Error);
            }
        },
    });
    const abort = new AbortController();
    let unwatch: (() => void) | undefined;
    const stop = () => {
        if (abort.signal.aborted) return;
        abort.abort();
        unwatch?.();
        unwatch = undefined;
        // An invalid update already closes the controller in the kernel.
        try { publish(fd, Buffer.from([3, 0, 0, 0, 0, 0, 0, 0])); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error; }
    };
    let failed: Error | undefined;
    const fail = (error: Error) => {
        if (abort.signal.aborted) return;
        failed = error;
        stop();
        options.onDecisionError?.(error);
    };
    const sync = (snapshot: NativeFilesystemPolicySnapshot) => {
        try {
            publish(fd, encodeNativeFilesystemPolicySnapshot(snapshot, protectedMemoryDirectory()));
        } catch (error) {
            fail(error as Error);
        }
    };
    let bridge: NativeFilesystemPolicyBridge | undefined;
    let offSnapshot: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    try {
        options.signal?.addEventListener("abort", stop, {once: true});
        offClose = view.policyBase.onClosed(() => fail(new Error("Policy base closed")));
        offSnapshot = view.policyBase.onSnapshotChanged(sync);
        bridge = new NativeFilesystemPolicyBridge(view, input, output, fail, abort.signal, options.onPolicyDeny);
        sync(view.baseSnapshot());
        if (failed) throw failed;
        await bridge.synchronizeSnapshot();
        abort.signal.throwIfAborted();
        unwatch = receive(transport, fd, input, abort.signal, fail);
        const result = await run(abort.signal);
        if (failed) throw failed;
        abort.signal.throwIfAborted();
        return result;
    } finally {
        options.signal?.removeEventListener("abort", stop);
        offSnapshot?.();
        offClose?.();
        bridge?.close();
        try {
            stop();
        } finally {
            input.destroy();
            output.destroy();
        }
    }
}
