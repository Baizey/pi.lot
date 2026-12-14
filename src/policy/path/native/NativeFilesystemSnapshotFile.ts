import {renameSync, rmSync, writeFileSync} from "node:fs";
import {protectedMemoryDirectory} from "../MemoryAccess.js";
import {encodeNativeFilesystemPolicySnapshot} from "./NativeFilesystemPolicyProtocol.js";
import type {NativeFilesystemPolicySnapshot} from "./NativeFilesystemPolicyView.js";

let temporarySequence = 0;

export function replaceNativeFilesystemSnapshotFile(
    snapshotPath: string,
    snapshot: NativeFilesystemPolicySnapshot,
): void {
    const temporaryPath = `${snapshotPath}.next-${process.pid}-${temporarySequence++}`;
    try {
        writeFileSync(
            temporaryPath,
            // Both the broker and standalone runner publish their base here. Native
            // cache hits never call the TypeScript evaluator, including explicit allows.
            encodeNativeFilesystemPolicySnapshot(snapshot, protectedMemoryDirectory()),
            {mode: 0o600},
        );
        renameSync(temporaryPath, snapshotPath);
    } finally {
        rmSync(temporaryPath, {force: true});
    }
}
