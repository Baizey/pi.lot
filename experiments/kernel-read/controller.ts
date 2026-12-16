import assert from "node:assert/strict";
import {isUtf8} from "node:buffer";
import {closeSync, read, statfsSync, writeSync} from "node:fs";
import {PassThrough, Writable} from "node:stream";
import {protectedMemoryDirectory} from "../../src/policy/path/MemoryAccess.js";
import {NativeFilesystemPolicyBridge} from "../../src/policy/path/native/NativeFilesystemPolicyBridge.js";
import {encodeNativeFilesystemPolicySnapshot} from "../../src/policy/path/native/NativeFilesystemPolicyProtocol.js";
import type {NativeFilesystemPolicySnapshot} from "../../src/policy/path/native/NativeFilesystemPolicyView.js";
import type {NativeFuseMountOptions} from "../../src/policy/path/native/native-fuse-runner.js";

function publish(fd: number, bytes: Buffer): void {
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("Short kernel policy publication");
}

// One blocking libuv read per active guest controller. The harness runs calls
// serially. STOP wakes a pending read before closing or reusing its descriptor.
async function receive(fd: number, input: PassThrough, signal: AbortSignal) {
    const event = Buffer.alloc(40 + 4096);
    while (!signal.aborted) {
        const size = await new Promise<number>((resolve, reject) => {
            read(fd, event, 0, event.length, null, (err, n) => err ? reject(err) : resolve(n));
        });
        if (signal.aborted) return;
        if (size <= 40 || !isUtf8(event.subarray(40, size))) {
            throw new Error("Kernel policy input closed or unrepresentable path");
        }
        input.write(Buffer.from(event.subarray(0, size)));
    }
}

export async function withController<T>(
    index: number,
    options: NativeFuseMountOptions,
    run: (signal: AbortSignal, source: string) => Promise<T>,
): Promise<T> {
    const view = options.policyView;
    const fd = 100 + index;
    const source = "/mnt/pilot-" + index;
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
    const stop = () => {
        if (abort.signal.aborted) return;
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
    let receiver: Promise<void> | undefined;
    let offSnapshot: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    try {
        assert.equal(statfsSync(source).type, 0x50494c54);
        options.signal?.throwIfAborted();
        options.signal?.addEventListener("abort", stop, {once: true});
        offClose = view.policyBase.onClosed(() => fail(new Error("Policy base closed")));
        offSnapshot = view.policyBase.onSnapshotChanged(sync);
        bridge = new NativeFilesystemPolicyBridge(view, input, output, fail, abort.signal, options.onPolicyDeny);
        sync(view.baseSnapshot());
        if (failed) throw failed;
        await bridge.synchronizeSnapshot();
        abort.signal.throwIfAborted();
        receiver = receive(fd, input, abort.signal).catch(fail);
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
            await receiver;
        } finally {
            input.destroy();
            output.destroy();
            closeSync(fd);
        }
    }
}
