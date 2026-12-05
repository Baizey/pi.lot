import {createReadStream} from "node:fs";
import {link, lstat, mkdir, opendir, unlink} from "node:fs/promises";
import path from "node:path";
import {createInterface} from "node:readline";
import {CHILD_SESSION_DIRECTORY} from "./ChildSessionStorage.js";
import {isNativeSessionId, SessionIdentity} from "./SessionIdentity.js";

export type ChildSessionMove = {from: string; to: string; status: "planned" | "moved" | "collision"};

/** An offline, byte-preserving move. The caller must stop Pi and let pending archives finish first. */
export async function* migrateChildSessions(directory: string, apply: boolean): AsyncIterable<ChildSessionMove> {
    const source = path.resolve(directory);
    if (path.basename(source) === CHILD_SESSION_DIRECTORY) throw new Error("Pass the parent session directory.");
    const destination = path.join(source, CHILD_SESSION_DIRECTORY);
    const entries = await opendir(source);
    for await (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const from = path.join(source, entry.name);
        if (!await isChildTranscript(from)) continue;
        const to = path.join(destination, entry.name);
        if (apply) {
            await mkdir(destination, {mode: 0o700}).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error;
            });
        }
        const storage = await lookup(destination);
        if (storage && !storage.isDirectory()) throw new Error(`Not a regular child session directory: ${destination}`);
        const existing = await lookup(to);
        if (existing && !await sameFile(from, to)) {
            yield {from, to, status: "collision"};
            continue;
        }
        if (apply) {
            // link() never replaces another file. If interrupted before unlink(), a rerun
            // recognizes the same inode and finishes without modifying the JSONL body.
            if (!existing) await link(from, to);
            await unlink(from);
        }
        yield {from, to, status: apply ? "moved" : "planned"};
    }
}

async function sameFile(from: string, to: string): Promise<boolean> {
    const [source, target] = await Promise.all([lstat(from, {bigint: true}), lstat(to, {bigint: true})]);
    return source.isFile() && target.isFile() && source.dev === target.dev && source.ino === target.ino;
}

async function lookup(file: string) {
    return lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
    });
}

async function isChildTranscript(file: string): Promise<boolean> {
    const input = createReadStream(file);
    const lines = createInterface({input, crlfDelay: Infinity});
    let identity: SessionIdentity | undefined;
    let legacyEvidence = false;
    try {
        for await (const line of lines) {
            if (!line.trim()) continue;
            let row: unknown;
            try {
                row = JSON.parse(line);
            } catch {
                // Leave malformed or incomplete transcripts in place.
                return false;
            }
            if (!isRecord(row)) return false;
            if (!identity) {
                if (row.type !== "session" || !isNativeSessionId(row.id)) return false;
                identity = new SessionIdentity(row.id);
                legacyEvidence = typeof row.parentSession === "string" && row.parentSession.length > 0;
            } else if (row.type === "session") return false;
            else if (row.type === "custom" && typeof row.customType === "string") identity.applyRecord(row.customType, row.data);
            else if (row.type === "session_info" && typeof row.name === "string" && row.name.startsWith("Subagent: ")) legacyEvidence = true;
        }
        return Boolean(identity?.childKind && !identity.identityConflict
            && (identity.identity || identity.parentAgentIdentifier || legacyEvidence));
    } finally {
        lines.close();
        input.destroy();
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
