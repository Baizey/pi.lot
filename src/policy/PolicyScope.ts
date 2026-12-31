import path from "node:path";
import {ParsedUri} from "./network/ParsedUri.js";
import {matchesPhysicalPath, resolvePhysicalPath} from "./path/validation.js";
import {isFilesystemAccess, type PolicyAccessType} from "./types.js";

export function resolveUri(accessType: PolicyAccessType, uri: string): string {
    return isFilesystemAccess(accessType) ? resolvePhysicalPath(uri) : new ParsedUri(uri).fullUri();
}

/** Retain the spelling the tool will use as well as the resolved name reviewed by policy. */
export class PolicyTarget {
    readonly uri: string;

    constructor(private readonly input: string, readonly accessType: PolicyAccessType) {
        this.uri = resolveUri(accessType, input);
    }

    isCurrent(): boolean {
        if (!isFilesystemAccess(this.accessType)) return true;
        return matchesPhysicalPath(this.input, this.uri)
            && (this.input === this.uri || matchesPhysicalPath(this.uri, this.uri));
    }
}

export function policyScopeHierarchy(
    inputUri: string,
    accessType: PolicyAccessType,
    maximumScopes = Number.MAX_SAFE_INTEGER,
): string[] {
    const uri = resolveUri(accessType, inputUri);
    const limit = Math.max(1, Math.floor(maximumScopes));
    if (!isFilesystemAccess(accessType)) {
        return new ParsedUri(uri).scopeHierarchy(limit).reverse();
    }

    const scopes: string[] = [];
    let current = uri;
    while (true) {
        if (scopes.length < limit) scopes.push(current);
        else scopes[limit - 1] = current;
        const parent = path.dirname(current);
        if (parent === current) return scopes;
        current = parent;
    }
}

export function policyScopeCovers(
    accessType: PolicyAccessType,
    coveringScope: string,
    candidateScope: string,
): boolean {
    if (!isFilesystemAccess(accessType)) {
        return new ParsedUri(candidateScope).isSubdomainOf(coveringScope);
    }

    const relative = path.relative(coveringScope, candidateScope);
    return relative === ""
        || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
