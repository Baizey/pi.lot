import {createHash, type Hash} from "node:crypto";
import {constants, type BigIntStats} from "node:fs";
import {lstat, open, readdir, realpath, type FileHandle} from "node:fs/promises";
import path from "node:path";
import {CURRENT_SESSION_VERSION, getAgentDir} from "@earendil-works/pi-coding-agent";
import {CHILD_SESSION_DIRECTORY} from "../sessions/ChildSessionStorage.js";
import {isNativeSessionId, SessionIdentity} from "../sessions/SessionIdentity.js";
import type {MemoryStore, Source} from "./MemoryStore.js";

export type Evidence = {source: Source; text: string; processed: boolean};
type SessionMetadata = {sessionId: string; started: number; digest: string; parentRef?: string};
export type HistorySession = SessionMetadata & {
    file: string; inode: string; size: number; stamp: string; parentId?: string;
};
type Inventory = {sessions: HistorySession[]; skipped: number; oversized: number; unchanged: number};
type Index = SessionMetadata & {remaining: Omit<Source, "sessionId">[]};

export class HistoryUnavailable extends Error {
    constructor(message = "Invalid or ambiguous session.", readonly tooLarge = false) {
        super(message);
    }
}

/** A run observes each native file once. Only publication, never the scan index, checkpoints dialogue. */
export async function discoverHistory(
    store: MemoryStore, directories: string[], signal: AbortSignal, report?: (message: string) => void,
): Promise<Inventory> {
    signal.throwIfAborted();
    const result: Inventory = {sessions: [], skipped: 0, oversized: 0, unchanged: 0};
    const root = path.resolve(getAgentDir(), "sessions");
    const locations = new Set<string>();
    for (const directory of directories) {
        signal.throwIfAborted();
        if (!directory || childDirectory(directory)) continue;
        try {
            locations.add(await realpath(directory));
        } catch (error) {
            if (!isFileError(error)) throw error;
            if (error.code !== "ENOENT") result.skipped++;
        }
    }
    for (const entry of await list(root)) {
        if (entry.isDirectory()) locations.add(path.join(root, entry.name));
    }

    const cache = new HistoryCache(store);
    const seen = new Set<string>();
    const candidates = new Map<string, {session: HistorySession; pending: boolean; cacheable: boolean} | null>();
    let lastReport = Date.now();
    for (const directory of locations) {
        signal.throwIfAborted();
        if (childDirectory(directory)) continue;
        for (const entry of await list(directory)) {
            signal.throwIfAborted();
            if (!entry.isFile() || !entry.name.endsWith(".jsonl") || childFilename(entry.name)) continue;
            const file = path.join(directory, entry.name);
            if (report && Date.now() - lastReport >= 250) {
                report(`Scanning history · ${seen.size} files`);
                lastReport = Date.now();
            }
            try {
                const stat = await lstat(file, {bigint: true});
                const inode = fileIdentity(stat);
                if (seen.has(inode)) continue;
                seen.add(inode);
                const stamp = fileStamp(stat);
                let index = cache.get(stamp);
                let cacheable = true;
                if (!index) {
                    const scan = await scanSession(store, file, stat, signal);
                    if (!scan) continue;
                    index = scan.index;
                    // A publication can complete legacy slice coverage without a whole-entry checkpoint.
                    cacheable = scan.cacheable;
                    if (cacheable) cache.put(stamp, index);
                }
                const {remaining, ...metadata} = index;
                const session = {...metadata, file, inode, stamp, size: Number(stat.size)};
                const previous = candidates.get(session.sessionId);
                if (previous === undefined) {
                    candidates.set(session.sessionId, {session, pending: remaining.length > 0, cacheable});
                } else if (previous?.session.digest !== session.digest) {
                    // Byte-identical copies are one session; divergent histories under one ID are ambiguous.
                    candidates.set(session.sessionId, null);
                }
            } catch (error) {
                signal.throwIfAborted();
                if (!(error instanceof HistoryUnavailable) && !isFileError(error)) throw error;
                result.skipped++;
                if (error instanceof HistoryUnavailable && error.tooLarge) {
                    result.oversized++;
                    report?.(error.message);
                }
            }
        }
    }
    signal.throwIfAborted();
    const active: string[] = [];
    // Resolve fork headers only against inventoried mains. Never open a path supplied by a transcript.
    const byFile = new Map<string, string>();
    for (const candidate of candidates.values()) {
        if (!candidate) {
            result.skipped++;
            continue;
        }
        if (candidate.cacheable) active.push(candidate.session.sessionId);
        byFile.set(fileReference(candidate.session.file), candidate.session.sessionId);
        if (!candidate.pending) result.unchanged++;
        else result.sessions.push(candidate.session);
    }
    cache.finish(active);
    for (const session of result.sessions) {
        if (session.parentRef) session.parentId = byFile.get(session.parentRef);
    }
    result.sessions.sort((a, b) => a.started - b.started || a.sessionId.localeCompare(b.sessionId));
    return result;

    async function list(directory: string) {
        try {
            return await readdir(directory, {withFileTypes: true});
        } catch (error) {
            if (!isFileError(error)) throw error;
            if (error.code !== "ENOENT") result.skipped++;
            return [];
        }
    }
}

export async function readHistorySession(store: MemoryStore, session: HistorySession, signal: AbortSignal): Promise<Evidence[]> {
    signal.throwIfAborted();
    try {
        const stat = await lstat(session.file, {bigint: true});
        if (fileIdentity(stat) !== session.inode || stat.size < session.size) throw changed();
        const scan = await scanSession(store, session.file, stat, signal, session);
        signal.throwIfAborted();
        if (!scan || scan.index.digest !== session.digest || scan.index.sessionId !== session.sessionId) throw changed();
        if (session.parentId) {
            for (const entry of scan.entries) {
                entry.processed ||= store.processed({...entry.source, sessionId: session.parentId});
            }
        }
        return scan.entries.some(entry => !entry.processed) ? scan.entries : [];
    } catch (error) {
        signal.throwIfAborted();
        if (isFileError(error)) throw new HistoryUnavailable("Session is no longer readable.");
        throw error;
    }
}

/** Most files remain untouched during inference. Reauthenticate changed files before publishing. */
export async function verifyHistorySession(store: MemoryStore, session: HistorySession, signal: AbortSignal): Promise<void> {
    try {
        if (fileStamp(await lstat(session.file, {bigint: true})) !== session.stamp) {
            await readHistorySession(store, session, signal);
        }
    } catch (error) {
        if (isFileError(error)) throw changed();
        throw error;
    }
    signal.throwIfAborted();
}

// SessionManager.open migrates old files in place. Instead, stream the native tree, retaining only
// its branch links and fingerprints during discovery and materializing dialogue for one editor call.
async function scanSession(store: MemoryStore, file: string, stat: BigIntStats, signal: AbortSignal, observed?: HistorySession) {
    signal.throwIfAborted();
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const size = observed?.size ?? Number(stat.size);
        const initial = await handle.stat({bigint: true});
        if (fileIdentity(initial) !== fileIdentity(stat) || initial.size < size) throw changed();
        const hash = createHash("sha256");
        const entries: Evidence[] = [];
        const remaining: Index["remaining"] = [];
        let cacheable = true;
        let identity: SessionIdentity | undefined;
        let legacyChild = false;
        let version = 1;
        let started = Number(stat.mtimeMs);
        let project = "";
        let parentRef: string | undefined;
        let leaf: string | null = null;
        const nearest = new Map<string, string | null>();
        const parents = new Map<string, string | null>();
        // Bound retained tree and dialogue memory, not the size of the file (often mostly tool output).
        let room = 64 * 1024 * 1024;
        for await (const line of lines(handle, size, hash, signal)) {
            signal.throwIfAborted();
            if (!line.trim()) continue;
            const row = parseRecord(line);
            if (!identity) {
                if (row.type !== "session" || !validId(row.id)) throw new HistoryUnavailable();
                if (row.version !== undefined) {
                    if (typeof row.version !== "number" || !Number.isInteger(row.version)
                        || row.version < 1 || row.version > CURRENT_SESSION_VERSION) throw new HistoryUnavailable();
                    version = row.version;
                }
                // Verify the actual header, never infer identity from a filename or parentSession (forks).
                identity = new SessionIdentity(row.id);
                if (identity.childKind) return null;
                if (typeof row.cwd === "string") project = row.cwd.slice(0, 256);
                if (typeof row.parentSession === "string" && path.isAbsolute(row.parentSession)) parentRef = fileReference(row.parentSession);
                const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
                if (Number.isFinite(time)) started = time;
                continue;
            }
            if (row.type === "session") throw new HistoryUnavailable();
            if (row.type === "custom" && typeof row.customType === "string") {
                identity.applyRecord(row.customType, row.data);
                if (identity.identityConflict) throw new HistoryUnavailable();
                if (identity.childKind) return null;
                if (row.customType === "pilot.subagent") {
                    if (!record(row.data) || (row.data.sessionId !== undefined && !validId(row.data.sessionId))) throw new HistoryUnavailable();
                    if (row.data.sessionId === undefined) legacyChild = true;
                }
            }
            if (row.type === "session_info" && typeof row.name === "string" && row.name.startsWith("Subagent: ")) legacyChild = true;
            const id = row.id ?? (version === 1 ? `v1:${nearest.size + 1}` : undefined);
            if (!validId(id) || nearest.has(id)) throw new HistoryUnavailable();
            if (row.parentId !== undefined) {
                if (row.parentId === null) leaf = null;
                else if (validId(row.parentId) && nearest.has(row.parentId)) leaf = nearest.get(row.parentId)!;
                else throw new HistoryUnavailable();
            }
            room -= 128 + 2 * id.length;
            if (row.type === "message") {
                const message = row.message;
                if (!record(message) || typeof message.role !== "string") throw new HistoryUnavailable();
                if (message.role === "user" || message.role === "assistant") {
                    const text = dialogue(message.content);
                    if (text.trim()) {
                        const time = typeof row.timestamp === "string" ? row.timestamp.slice(0, 40) : "";
                        const context = `parent=${leaf ?? "root"} ${time} ${project}`.trim();
                        room -= 512 + 2 * (context.length + text.length);
                        if (room < 0) throw oversized();
                        const evidence = identify(store, identity.sessionId, id, message.role, context, text, signal);
                        if (!evidence.processed) {
                            remaining.push({entryId: id, fingerprint: evidence.source.fingerprint});
                            if (text.length > LEGACY_SLICE) cacheable = false;
                        }
                        if (observed) {
                            parents.set(id, leaf);
                            entries.push({...evidence, text: `${message.role} ${context}\n${text}`});
                        }
                        leaf = id;
                    }
                }
            }
            if (room < 0) throw oversized();
            nearest.set(id, leaf);
        }
        if (!identity) throw new HistoryUnavailable();
        // The dreamer's own usage can grow the command session. A correction or late identity
        // marker instead invalidates the entire proposal until the next manual inventory.
        const digest = hash.digest("hex");
        if (observed && stat.size > size) {
            for await (const line of lines(handle, Number(stat.size), undefined, signal, size)) {
                if (line.trim() && parseRecord(line).type !== "usage") throw changed();
            }
        }
        const end = await lstat(file, {bigint: true});
        if (fileStamp(end) !== fileStamp(stat)) throw changed();
        if (!identity.identity && legacyChild) return null;
        if (observed) {
            const active = new Set<string>();
            while (leaf !== null) {
                active.add(leaf);
                leaf = parents.get(leaf)!;
            }
            for (const entry of entries) entry.text = (active.has(entry.source.entryId) ? "[active] " : "[alternate] ") + entry.text;
        }
        return {entries, cacheable, index: {sessionId: identity.sessionId, started, digest, ...(parentRef ? {parentRef} : {}), remaining}};
    } finally {
        await handle.close();
    }
}

const LEGACY_SLICE = 8192;

function identify(store: MemoryStore, sessionId: string, entryId: string, role: string, context: string, text: string, signal: AbortSignal) {
    const sourceAt = (offset: number, part: string): Source => ({sessionId, entryId,
        fingerprint: createHash("sha256").update(JSON.stringify([role, context, offset, part])).digest("hex")});
    const source = sourceAt(0, text);
    if (store.processed(source)) return {source, processed: true};
    // Prior releases published individual 8192-code-unit slices, avoiding a trailing high surrogate.
    // Only *complete* legacy coverage is equivalent to processing the new whole-entry fingerprint.
    if (text.length <= LEGACY_SLICE) return {source, processed: false};
    for (let start = 0; start < text.length;) {
        signal.throwIfAborted();
        let end = Math.min(start + LEGACY_SLICE, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
        if (!store.processed(sourceAt(start, text.slice(start, end)))) return {source, processed: false};
        start = end;
    }
    return {source, processed: true};
}

async function* lines(handle: FileHandle, size: number, hash: Hash | undefined, signal: AbortSignal, offset = 0): AsyncGenerator<string> {
    let buffer = Buffer.allocUnsafe(1024);
    const decoder = new TextDecoder("utf-8", {fatal: true});
    let line = "";
    while (offset < size) {
        signal.throwIfAborted();
        // A renamed child can still be excluded from its header alone.
        if (offset && buffer.length === 1024) buffer = Buffer.allocUnsafe(64 * 1024);
        const count = Math.min(buffer.length, size - offset);
        const {bytesRead} = await handle.read(buffer, 0, count, offset);
        signal.throwIfAborted();
        if (!bytesRead) throw changed();
        offset += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        hash?.update(chunk);
        let start = 0;
        while (start < chunk.length) {
            const newline = chunk.indexOf(10, start);
            const end = newline < 0 ? chunk.length : newline;
            try {
                line += decoder.decode(chunk.subarray(start, end), {stream: newline < 0 && offset < size});
            } catch {
                throw new HistoryUnavailable("Invalid session encoding.");
            }
            if (line.length > 32 * 1024 * 1024) throw oversized();
            if (newline < 0) break;
            yield line;
            line = "";
            start = end + 1;
        }
    }
    if (line) yield line;
}

/** Only verified mains are cached. The file stamp allows a lookup even for custom names;
 * the session ID always comes from a verified header, never from a filename. */
class HistoryCache {
    private readonly lookup;
    private readonly save;
    private readonly pending: [string, string, string][] = [];

    constructor(private readonly store: MemoryStore) {
        const {db} = store;
        db.transaction(() => {
            // Old path keys include child exclusions. Rebuild only this disposable index on discovery.
            if (db.prepare("SELECT 1 FROM pragma_table_info('memory_history_cache') WHERE name='file'").get()) {
                db.exec("DROP TABLE memory_history_cache");
            }
            db.exec(`CREATE TABLE IF NOT EXISTS memory_history_cache(
                sessionId TEXT PRIMARY KEY, stamp TEXT NOT NULL UNIQUE, metadata TEXT NOT NULL
            ) WITHOUT ROWID`);
        }).immediate();
        this.lookup = db.prepare("SELECT sessionId,metadata FROM memory_history_cache WHERE stamp=?");
        this.save = db.prepare("INSERT OR REPLACE INTO memory_history_cache(sessionId,stamp,metadata) VALUES (?,?,?)");
    }

    get(stamp: string): Index | undefined {
        const row = this.lookup.get(stamp) as {sessionId: string; metadata: string} | undefined;
        if (!row) return;
        const {sessionId} = row;
        const index: Index = {...JSON.parse(row.metadata), sessionId};
        const remaining = index.remaining.filter(source => !this.store.processed({...source, sessionId}));
        if (remaining.length !== index.remaining.length) {
            index.remaining = remaining;
            this.put(stamp, index);
        }
        return index;
    }

    put(stamp: string, {sessionId, ...metadata}: Index): void {
        const json = JSON.stringify(metadata);
        this.pending.push([sessionId, stamp, json]);
        if (this.pending.length >= 128 || json.length >= 64 * 1024) this.flush();
    }

    finish(active: string[]): void {
        this.flush();
        this.store.db.prepare(`DELETE FROM memory_history_cache
            WHERE sessionId NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(active));
    }

    private flush(): void {
        if (!this.pending.length) return;
        this.store.db.transaction(() => {
            for (const row of this.pending) this.save.run(...row);
        })();
        this.pending.length = 0;
    }
}

// Only Pi's timestamped filenames reserve child prefixes. Explicit and renamed files need a header check.
function childFilename(name: string): boolean {
    const id = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)\.jsonl$/.exec(name)?.[1];
    return !!id && !!new SessionIdentity(id).childKind;
}

function fileReference(file: string): string {
    return createHash("sha256").update(file).digest("base64url");
}

function dialogue(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) throw new HistoryUnavailable();
    const parts: string[] = [];
    for (const block of content) {
        if (!record(block) || typeof block.type !== "string") throw new HistoryUnavailable();
        if (block.type !== "text") continue;
        if (typeof block.text !== "string") throw new HistoryUnavailable();
        parts.push(block.text);
    }
    return parts.join("\n");
}

function childDirectory(directory: string): boolean {
    return path.resolve(directory).split(path.sep).includes(CHILD_SESSION_DIRECTORY);
}

function fileIdentity(stat: BigIntStats): string {
    if (!stat.isFile()) throw new HistoryUnavailable();
    return `${stat.dev}:${stat.ino}`;
}

function fileStamp(stat: BigIntStats): string {
    return `3:${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function changed(): HistoryUnavailable {
    return new HistoryUnavailable("Session changed since discovery.");
}

function oversized(): HistoryUnavailable {
    return new HistoryUnavailable("Session too large to read safely in memory; no dialogue checkpointed.", true);
}

function parseRecord(line: string): Record<string, unknown> {
    let value: unknown;
    try {
        value = JSON.parse(line);
    } catch {
        throw new HistoryUnavailable("Malformed or incomplete session record.");
    }
    if (!record(value) || typeof value.type !== "string") throw new HistoryUnavailable();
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
