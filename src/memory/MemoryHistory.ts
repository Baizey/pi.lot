import {createHash} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath, type FileHandle} from "node:fs/promises";
import path from "node:path";
import {CURRENT_SESSION_VERSION, getAgentDir} from "@earendil-works/pi-coding-agent";
import {CHILD_SESSION_DIRECTORY} from "../sessions/ChildSessionStorage.js";
import {isNativeSessionId, SessionIdentity} from "../sessions/SessionIdentity.js";
import type {MemoryStore, Source} from "./MemoryStore.js";

type Evidence = {source: Source; text: string};
type Batch = {entries: Evidence[]; pending: number; skipped: number};
type Scan = {entries: Evidence[]; remaining: Source[]; full: boolean};
const MAX_ENTRIES = 128;

/** Only publication checkpoints evidence. This disposable index holds no transcript text. */
export async function collectHistory(
    store: MemoryStore, directories: string[], signal: AbortSignal, maxChars: number,
): Promise<Batch> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(maxChars) || maxChars < 64) throw new RangeError("History needs at least 64 characters.");
    const batch: Batch = {entries: [], pending: 0, skipped: 0};
    const root = path.resolve(getAgentDir(), "sessions");
    const locations = new Set<string>();
    for (const directory of directories) {
        signal.throwIfAborted();
        if (!directory || path.basename(directory) === CHILD_SESSION_DIRECTORY) continue;
        try {
            locations.add(await realpath(directory));
        } catch (error) {
            if (!isFileError(error)) throw error;
            if (error.code !== "ENOENT") batch.skipped++;
        }
    }
    for (const entry of await list(root)) {
        if (entry.isDirectory()) locations.add(path.join(root, entry.name));
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS memory_history_cache(
        file TEXT PRIMARY KEY, stamp TEXT NOT NULL, remaining TEXT NOT NULL
    ) WITHOUT ROWID`);
    const cached = store.db.prepare("SELECT remaining FROM memory_history_cache WHERE file=? AND stamp=?");
    const save = store.db.prepare("INSERT OR REPLACE INTO memory_history_cache(file,stamp,remaining) VALUES (?,?,?)");
    const seenFiles = new Set<string>();
    let room = maxChars;
    for (const directory of [...locations].sort()) {
        signal.throwIfAborted();
        if (path.basename(directory) === CHILD_SESSION_DIRECTORY) continue;
        const files = (await list(directory)).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
        for (const file of files.map(entry => path.join(directory, entry.name)).sort()) {
            signal.throwIfAborted();
            try {
                const stat = await lstat(file, {bigint: true});
                const stamp = fileStamp(stat, maxChars);
                const key = `${stat.dev}:${stat.ino}`;
                if (seenFiles.has(key)) continue;
                seenFiles.add(key);
                const hit = cached.get(file, stamp) as {remaining: string} | undefined;
                if (hit) {
                    const indexed = JSON.parse(hit.remaining) as Source[];
                    const pending = indexed.filter(source => !store.processed(source));
                    if (!room || !pending.length) {
                        batch.pending += pending.length;
                        if (pending.length !== indexed.length) save.run(file, stamp, JSON.stringify(pending));
                        continue;
                    }
                }
                const scan = await readSession(file, stamp, store, signal, maxChars, room, MAX_ENTRIES - batch.entries.length);
                const remaining = JSON.stringify(scan.remaining);
                if (hit?.remaining !== remaining) save.run(file, stamp, remaining);
                batch.pending += scan.remaining.length;
                batch.entries.push(...scan.entries);
                room = scan.full ? 0 : room - scan.entries.reduce((n, entry) => n + entry.text.length, 0);
            } catch (error) {
                signal.throwIfAborted();
                // A concurrent append, a malformed file or conflicting identity must not admit a partial session.
                if (!(error instanceof InvalidSession) && !isFileError(error)) throw error;
                batch.skipped++;
            }
        }
    }
    signal.throwIfAborted();
    return batch;

    async function list(directory: string) {
        try {
            return await readdir(directory, {withFileTypes: true});
        } catch (error) {
            if (!isFileError(error)) throw error;
            if (error.code !== "ENOENT") batch.skipped++;
            return [];
        }
    }
}

// Opening through SessionManager.open would rewrite v1/v2 files and assign fresh random entry IDs.
async function readSession(
    file: string, stamp: string, store: MemoryStore, signal: AbortSignal, maxChars: number, room: number, slots: number,
): Promise<Scan> {
    const scan = new SessionBatch(store, signal, maxChars, room, slots);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (fileStamp(await handle.stat({bigint: true}), maxChars) !== stamp) throw new InvalidSession();
        let identity: SessionIdentity | undefined;
        let legacyChild = false;
        let version = 1;
        let project = "";
        let leaf: string | null = null;
        // Collapse non-dialogue entries so branch links still make sense across omitted tools and metadata.
        const nearest = new Map<string, string | null>();
        const parents = new Map<string, string | null>();
        for await (const line of lines(handle, signal)) {
            signal.throwIfAborted();
            if (!line.trim()) continue;
            const row = parseRecord(line);
            if (!identity) {
                if (row.type !== "session" || !validId(row.id)) throw new InvalidSession();
                if (row.version !== undefined) {
                    if (typeof row.version !== "number" || !Number.isInteger(row.version)
                        || row.version < 1 || row.version > CURRENT_SESSION_VERSION) throw new InvalidSession();
                    version = row.version;
                }
                identity = new SessionIdentity(row.id);
                if (typeof row.cwd === "string") project = row.cwd.slice(0, 256);
                continue;
            }
            if (row.type === "session") throw new InvalidSession();
            if (row.type === "custom" && typeof row.customType === "string") {
                identity.applyRecord(row.customType, row.data);
                if (row.customType === "pilot.subagent" && (!record(row.data) || row.data.sessionId === undefined)) legacyChild = true;
            }
            if (row.type === "session_info" && typeof row.name === "string" && row.name.startsWith("Subagent: ")) legacyChild = true;
            const id = row.id ?? (version === 1 ? `v1:${nearest.size + 1}` : undefined);
            if (!validId(id) || nearest.has(id)) throw new InvalidSession();
            if (row.parentId !== undefined) {
                if (row.parentId === null) leaf = null;
                else if (validId(row.parentId) && nearest.has(row.parentId)) leaf = nearest.get(row.parentId)!;
                else throw new InvalidSession();
            }
            const message = row.type === "message" ? row.message : undefined;
            if (record(message) && (message.role === "user" || message.role === "assistant")) {
                const text = dialogue(message.content);
                if (text.trim()) {
                    parents.set(id, leaf);
                    const time = typeof row.timestamp === "string" ? row.timestamp.slice(0, 40) : "";
                    scan.add(identity.sessionId, id, message.role, text, `parent=${leaf ?? "root"} ${time} ${project}`.trim());
                    leaf = id;
                }
            }
            nearest.set(id, leaf);
        }
        if (!identity || identity.identityConflict || fileStamp(await lstat(file, {bigint: true}), maxChars) !== stamp) {
            throw new InvalidSession();
        }
        if (identity.childKind || (!identity.identity && legacyChild)) return {entries: [], remaining: [], full: false};
        const active = new Set<string>();
        while (leaf !== null) {
            active.add(leaf);
            leaf = parents.get(leaf)!;
        }
        for (const entry of scan.entries) {
            entry.text = (active.has(entry.source.entryId) ? "[active] " : "[alternate] ") + entry.text;
        }
        return scan;
    } finally {
        await handle.close();
    }
}

// Bound a single JSON record as well as the batch. An over-limit or broken record rejects the
// entire file (including any earlier dialogue): it could contain late child identity evidence.
async function* lines(handle: FileHandle, signal: AbortSignal): AsyncGenerator<string> {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder("utf-8", {fatal: true});
    let line = "";
    for (;;) {
        signal.throwIfAborted();
        const {bytesRead} = await handle.read(buffer);
        signal.throwIfAborted();
        let chunk: string;
        try {
            chunk = decoder.decode(buffer.subarray(0, bytesRead), {stream: bytesRead !== 0});
        } catch {
            throw new InvalidSession();
        }
        let start = 0;
        for (;;) {
            const newline = chunk.indexOf("\n", start);
            line += chunk.slice(start, newline < 0 ? undefined : newline);
            if (line.length > 32 * 1024 * 1024) throw new InvalidSession();
            if (newline < 0) break;
            yield line;
            line = "";
            start = newline + 1;
        }
        if (!bytesRead) {
            if (line) yield line;
            return;
        }
    }
}

class SessionBatch implements Scan {
    readonly entries: Evidence[] = [];
    readonly remaining: Source[] = [];

    constructor(
        private readonly store: MemoryStore, private readonly signal: AbortSignal, private readonly maxChars: number,
        private room: number, private readonly slots: number,
    ) {}

    get full(): boolean {
        return !this.room || this.entries.length === this.slots;
    }

    add(sessionId: string, entryId: string, role: string, text: string, context: string): void {
        // Reserve room for the longer branch label, role, numeric offset and separators.
        const details = context.slice(0, Math.min(256, Math.floor(this.maxChars / 3))).replace(/[\uD800-\uDBFF]$/u, "");
        const chunkSize = Math.min(8192, this.maxChars - details.length - 36);
        for (let start = 0; start < text.length;) {
            this.signal.throwIfAborted();
            let end = Math.min(start + chunkSize, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
            const part = text.slice(start, end);
            // Every slice checkpoints only its own text under the native ID. Changing the active leaf
            // alone does not make previously read dialogue new evidence.
            const fingerprint = createHash("sha256").update(JSON.stringify([role, context, start, part])).digest("hex");
            const source = {sessionId, entryId, fingerprint};
            if (!this.store.processed(source)) {
                this.remaining.push(source);
                if (!this.full) {
                    const offset = text.length > chunkSize ? ` @${start}` : "";
                    const body = `${role}${offset} ${details}\n${part}`;
                    const length = body.length + "[alternate] ".length;
                    if (length <= this.room) this.entries.push({source, text: body});
                    this.room = Math.max(0, this.room - length);
                }
            }
            start = end;
        }
    }
}

function dialogue(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.filter(record).filter(block => block.type === "text" && typeof block.text === "string")
        .map(block => block.text).join("\n");
}

function fileStamp(stat: BigIntStats, maxChars: number): string {
    if (!stat.isFile()) throw new InvalidSession();
    return `1:${maxChars}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

class InvalidSession extends Error {}

function parseRecord(line: string): Record<string, unknown> {
    let value: unknown;
    try {
        value = JSON.parse(line);
    } catch {
        throw new InvalidSession();
    }
    if (!record(value) || typeof value.type !== "string") throw new InvalidSession();
    return value;
}

function validId(id: unknown): id is string {
    return isNativeSessionId(id) && Boolean(id.trim());
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFileError(error: unknown): error is NodeJS.ErrnoException {
    return error instanceof Error && "syscall" in error;
}
