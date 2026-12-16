import {acquire, transport} from "./lease.js";
import {isUtf8} from "node:buffer";
import {readSync, writeSync} from "node:fs";
import {PassThrough, Writable} from "node:stream";
import {protectedMemoryDirectory} from "../../src/policy/path/MemoryAccess.js";
import {NativeFilesystemPolicyBridge} from "../../src/policy/path/native/NativeFilesystemPolicyBridge.js";
import {encodeNativeFilesystemPolicySnapshot} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import type {NativeFilesystemPolicySnapshot} from "../../src/policy/path/native/NativeFilesystemPolicyView.js";
import type {NativeFuseMountOptions} from "../../src/policy/path/native/native-fuse-runner.js";

function publish(fd: number, bytes: Buffer): void {
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("Short kernel policy publication");
}

// Level-triggered polling leaves libuv's filesystem workers available for
// actual reads. Limit each batch so other views can also make progress.
function receive(fd: number, input: PassThrough, signal: AbortSignal, fail: (error: Error) => void) {
    const event = Buffer.alloc(40 + 4096);
    transport.watch(fd, status => {
        try {
            if (status < 0) throw new Error("Controller polling failed " + status);
            for (let i = 0; i < 16 && !signal.aborted; i++) {
                const size = readSync(fd, event, 0, event.length, null);
                if (size <= 40 || !isUtf8(event.subarray(40, size))) {
                    throw new Error("Kernel policy input closed or unrepresentable path");
                }
                input.write(Buffer.from(event.subarray(0, size)));
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EAGAIN") fail(error as Error);
        }
    });
    return () => transport.watch(fd, null);
}

export async function withController<T>(
    index: number,
    options: NativeFuseMountOptions,
    run: (signal: AbortSignal, source: string) => Promise<T>,
    mode: "read" | "edit" = "read",
): Promise<T> {
    const view = options.policyView;
    options.signal?.throwIfAborted();
    const {fd, source, releaseAfterWorker} = acquire(index, mode);
    const input = new PassThrough();
    const output = new Writable({
        write(data: Buffer, _encoding, done) {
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
        unwatch?.();
        unwatch = undefined;
        abort.abort();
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
        unwatch = receive(fd, input, abort.signal, fail);
        const result = await run(abort.signal, source);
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
            await releaseAfterWorker();
        }
    }
}
