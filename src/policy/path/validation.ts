import path from "node:path";
import fs from "node:fs";

export function resolvePhysicalPath(input: string): string {
    const normalized = stripTrailingPathSeparators(path.resolve(input).normalize());
    return tryResolvePhysicalPath(normalized) ?? normalized;
}

/** Recheck the spelling the tool will use. A failed lookup cannot confirm a pending approval. */
export function matchesPhysicalPath(input: string, expected: string): boolean {
    return tryResolvePhysicalPath(stripTrailingPathSeparators(path.resolve(input))) === expected;
}

function tryResolvePhysicalPath(normalized: string): string | undefined {
    try {
        const existingAncestor = nearestExistingAncestor(normalized);
        if (!existingAncestor) return undefined;
        const physicalAncestor = stripTrailingPathSeparators(fs.realpathSync.native(existingAncestor));
        const suffix = path.relative(existingAncestor, normalized);
        return suffix
            ? stripTrailingPathSeparators(path.join(physicalAncestor, suffix))
            : physicalAncestor;
    } catch {
        return undefined;
    }
}

function stripTrailingPathSeparators(
    input: string,
    pathParser: typeof path = path,
): string {
    const root = pathParser.parse(input).root;
    // Linux treats backslashes as filename characters, not path separators.
    const stripped = input.replace(/\/+$/g, "");
    return stripped.length < root.length ? root : stripped;
}

function nearestExistingAncestor(input: string): string | null {
    let current = input;
    while (true) {
        // Do not skip dangling symlinks: their directory entry exists even if realpath fails.
        if (fs.lstatSync(current, {throwIfNoEntry: false})) return current;
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}