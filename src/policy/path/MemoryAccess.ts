import {lstatSync, readlinkSync, realpathSync} from "node:fs";
import path from "node:path";
import {memoryDirectory} from "../../memory/MemoryPath.js";
import {policyScopeCovers} from "../PolicyScope.js";
import {
    isFilesystemAccess,
    PolicyAccessType,
    PolicyLifetime,
    PolicyResolutionSource,
    PolicyResponse,
    PolicyResult,
} from "../types.js";
import {resolvePhysicalPath} from "./validation.js";

export function protectedMemoryDirectory(): string {
    return resolvePhysicalPath(memoryDirectory());
}

/** A system boundary, never a grant that can be persisted, inherited or overridden. */
export function memoryAccessDenial(uri: string, accessType: PolicyAccessType): PolicyResult | undefined {
    if (!isFilesystemAccess(accessType)) return;
    const root = protectedMemoryDirectory();
    if (!policyScopeCovers(accessType, root, uri)) {
        // The filesystem root has no directory entry to replace. Preserve its policy semantics.
        if (accessType !== PolicyAccessType.FS_WRITE || uri === path.sep) return;
        // Also protect the directory entries above the store from replacement or rename.
        if (!policyScopeCovers(accessType, uri, root) && !linksIntoMemory(uri, root)) return;
    }
    return PolicyResult.of({
        evaluatedUri: uri,
        evaluatedAccessType: accessType,
        matchedPattern: root,
        matchedStatus: PolicyResponse.DENIED,
        matchedLifetime: PolicyLifetime.SESSION,
        matchedReason: "Local memory is private. Use the memory tool for lookups and /memory for user management.",
        resolutionSource: PolicyResolutionSource.SYSTEM,
    });
}

// realpath resolves existing targets, but a write can also create the missing
// target of a dangling final symlink (for example a temporary SQLite side file).
function linksIntoMemory(uri: string, root: string): boolean {
    for (let depth = 0; depth < 40; depth++) {
        if (!lstatSync(uri, {throwIfNoEntry: false})?.isSymbolicLink()) return false;
        const target = readlinkSync(uri);
        const absolute = path.isAbsolute(target) ? target : `${path.dirname(uri)}/${target}`;
        // Let the filesystem interpret '..' after any intermediate symlinks.
        const parent = realpathSync.native(path.dirname(absolute));
        uri = path.join(parent, path.basename(absolute));
        if (policyScopeCovers(PolicyAccessType.FS_WRITE, root, uri)) return true;
    }
    return true; // Linux will not follow longer chains; fail closed on cycles.
}
