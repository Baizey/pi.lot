import fs from "node:fs";
import path from "node:path";
import type {ExtensionContext, UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import {Check} from "typebox/value";
import {ArchiveLock} from "../server/ArchiveLock.js";
import {JsonDefaultsFile} from "../storage/JsonDefaultsFile.js";
import {DreamEditor} from "./DreamEditor.js";
import {DreamReaders, dreamDeferral, type DreamDeferral} from "./DreamReaders.js";
import {discoverHistory, type HistorySession, readHistorySession, verifyHistorySession} from "./MemoryHistory.js";
import {memoryDirectory} from "./MemoryPath.js";
import {AUTO_SUBAGENT_MODEL} from "../subagents/SubagentDefaults.js";
import {MemoryStore, type Snapshot} from "./MemoryStore.js";

export const MAX_DREAM_READERS = 8;
const DEFAULT_READERS = 4;
const settingsSchema = Type.Object({
    model: Type.String({maxLength: 512}),
    thinking: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    maxTurns: Type.Integer({minimum: 2, maximum: 32}),
    readers: Type.Integer({minimum: 1, maximum: MAX_DREAM_READERS}),
}, {additionalProperties: false});
export type MemorySettings = Static<typeof settingsSchema>;

export type DreamStatus = {
    phase: string;
    completed?: number;
    total?: number;
    tokens?: number;
    model?: string;
    etaSeconds?: number;
    failures?: number;
    rejected?: number;
};

export type DreamRun = {
    settings: MemorySettings;
    model: string;
    signal?: AbortSignal;
    report?: (status: DreamStatus) => void;
};

function decode(value: unknown): MemorySettings {
    // Older files stored a lookup switch and used an empty model until a user picked one.
    if (value && typeof value === "object" && "enabled" in value && typeof value.enabled === "boolean") {
        const {enabled, ...settings} = value;
        value = settings;
    }
    if (value && typeof value === "object" && !("readers" in value)) value = {...value, readers: DEFAULT_READERS};
    if (!Check(settingsSchema, value)) throw new Error("Invalid dream settings.");
    return {...value, model: value.model || AUTO_SUBAGENT_MODEL};
}

/** Only /memory dream starts a run; there is no scheduler. */
export class MemoryRuntime {
    private readonly file: JsonDefaultsFile<MemorySettings>;

    constructor(
        private readonly directory = memoryDirectory(),
        private readonly appendUsage?: (record: UsageRecord) => void,
        private readonly editor = new DreamEditor(),
    ) {
        this.file = new JsonDefaultsFile<MemorySettings>(path.join(directory, "settings.json"), "memory settings", decode,
            () => ({model: AUTO_SUBAGENT_MODEL, thinking: "medium", maxTurns: 8, readers: DEFAULT_READERS}));
    }

    settings(): MemorySettings {
        return this.file.load();
    }

    save(settings: MemorySettings): void {
        this.file.save(decode(settings));
    }

    open(): MemoryStore {
        return new MemoryStore(this.directory);
    }

    overview(): {memory: string; last: string} {
        return this.withStore((store) => ({
            memory: wikiSummary(store.snapshot()),
            last: new DreamJournal(store).recent()[0] ?? "No dreams yet.",
        }));
    }

    history(): string[] {
        return this.withStore((store) => new DreamJournal(store).recent());
    }

    private withStore<T>(read: (store: MemoryStore) => T): T {
        const store = this.open();
        try { return read(store); } finally { store.close(); }
    }

    async dream(ctx: ExtensionContext, run: DreamRun): Promise<string> {
        this.checkSettings(run);
        const lock = new ArchiveLock(path.join(this.directory, "dream.lock"));
        if (!lock.acquire()) throw new Error("A dream is already running in another pi.lot instance.");
        // ctx.signal belongs to the foreground agent turn, not this background run.
        try {
            const store = this.open();
            try {
                return await this.processHistory(ctx, store, run, run.signal ?? AbortSignal.any([]));
            } finally {
                store.close();
            }
        } finally {
            lock.release();
        }
    }

    private checkSettings({settings, model}: DreamRun): void {
        const current = this.settings();
        if (!model || model === AUTO_SUBAGENT_MODEL || (settings.model !== AUTO_SUBAGENT_MODEL && settings.model !== model)) {
            throw new Error("Dream model not resolved.");
        }
        if (current.model !== settings.model || current.thinking !== settings.thinking || current.maxTurns !== settings.maxTurns
            || current.readers !== settings.readers) {
            throw new Error("Dream settings changed. Run again to use the new settings.");
        }
    }

    private async processHistory(ctx: ExtensionContext, store: MemoryStore, run: DreamRun, signal: AbortSignal): Promise<string> {
        const journal = new DreamJournal(store);
        const started = Date.now();
        const progress = new DreamProgress();
        const scan = (phase: string) => run.report?.({phase});
        let failure: unknown;
        try {
            signal.throwIfAborted();
            scan("Scanning saved sessions");
            const inventory = await discoverHistory(store, journal.sessionDirectories(ctx), signal, scan);
            progress.excluded = inventory.excluded;
            progress.skipped = inventory.skipped - inventory.oversized;
            progress.oversized = inventory.oversized;
            progress.unchanged = inventory.unchanged;
            progress.remaining = inventory.sessions.length;
            await this.integrate(ctx, store, run, inventory.sessions, progress, signal);
        } catch (error) {
            if (!signal.aborted) failure = error;
        }
        const outcome = signal.aborted ? "Cancelled" : failure ? "Stopped" : "Finished";
        const summary = progress.summary(outcome);
        journal.record(started, summary);
        if (failure) {
            const reason = failure instanceof Error ? failure.message : "Unable to finish dreaming.";
            throw new Error(reason + "\n" + summary, {cause: failure});
        }
        return [summary, wikiSummary(store.snapshot()), ...progress.recent()].join("\n");
    }

    private async integrate(ctx: ExtensionContext, store: MemoryStore, run: DreamRun, sessions: HistorySession[],
        progress: DreamProgress, signal: AbortSignal): Promise<void> {
        if (!sessions.length) return;
        const settings = {...run.settings, model: run.model};
        const lookups = store.recentLookups(500);
        const started = performance.now();
        let current: DreamStatus = {phase: "Reading"};
        const report = (phase = current.phase) => {
            current = {...current, phase, tokens: progress.tokens, failures: progress.failed, rejected: progress.rejected};
            run.report?.(current);
        };
        // Count work from every reader without letting a later session replace the writer's phase.
        const usage = (session: HistorySession) => (record: UsageRecord) => {
            progress.charge(session, record.usage.totalTokens);
            this.appendUsage?.(record);
            report();
        };
        const readers = new DreamReaders(sessions, settings.readers, signal, async (session, taskSignal) => {
            const entries = await readHistorySession(store, session, taskSignal);
            if (!entries.length) return {entries};
            taskSignal.throwIfAborted();
            this.checkSettings(run);
            return this.editor.extract(ctx, settings, entries, taskSignal, usage(session));
        });
        try {
            for (const [completed, session] of sessions.entries()) {
                readers.signal.throwIfAborted();
                // Estimate end-to-end throughput, not the sum of overlapping reader times.
                const etaSeconds = completed < 5 ? undefined
                    : (performance.now() - started) / 1000 / completed * progress.remaining;
                current = {phase: "Reading", completed, total: sessions.length, etaSeconds};
                report();
                try {
                    const reading = await readers.take(session);
                    if (!reading.entries.length) {
                        progress.unchanged++;
                    } else {
                        // A queued observation is not a wiki edit. Only this writer sees the latest
                        // snapshot and its private sources, after every earlier session has settled.
                        await verifyHistorySession(store, session, readers.signal);
                        this.checkSettings(run);
                        const snapshot = store.snapshot();
                        const hints = lookups.filter(lookup => lookup.sessionId === session.sessionId).slice(0, 8);
                        const sources = reading.entries.map(entry => entry.source);
                        const changes = await this.editor.propose(ctx, settings, snapshot, reading, hints,
                            readers.signal, usage(session), report, id => store.sources(id),
                            draft => store.checkPrivateIds(draft, sources));
                        await verifyHistorySession(store, session, readers.signal);
                        this.checkSettings(run);
                        const next = store.publish(snapshot.revision, changes, sources);
                        progress.committed(session, snapshot, next);
                    }
                } catch (error) {
                    readers.signal.throwIfAborted();
                    const deferred = dreamDeferral(error);
                    if (!deferred) throw error;
                    progress.defer(deferred);
                    if (deferred.kind === "failed") this.logFailure(run.model, completed + 1, deferred);
                }
                progress.remaining--;
                if (progress.remaining) progress.checkHealth();
            }
        } finally {
            // No reader may outlive its SQLite handle, session usage sink or exclusive writer lock.
            await readers.close();
        }
    }

    private logFailure(model: string, position: number, failure: Extract<DreamDeferral, {kind: "failed"}>): void {
        const directory = path.join(path.dirname(this.directory), "logs");
        const record = {
            time: new Date().toISOString(), model, position, reason: failure.reason,
            issues: failure.failure === "submission" ? failure.issues : undefined,
        };
        try {
            fs.mkdirSync(directory, {recursive: true, mode: 0o700});
            const dir = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            try {
                const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
                    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
                const file = fs.openSync(`/proc/self/fd/${dir}/dream-errors.log`, flags, 0o600);
                try {
                    const stat = fs.fstatSync(file);
                    if (!stat.isFile() || stat.nlink !== 1) return;
                    if (stat.mode & 0o077) fs.fchmodSync(file, 0o600);
                    fs.writeSync(file, JSON.stringify(record) + "\n");
                } finally { fs.closeSync(file); }
            } finally { fs.closeSync(dir); }
        } catch {
            // A missing log must not interrupt the writer or change whether a session is retried.
        }
    }
}

function count(n: number, singular: string, plural = singular + "s"): string {
    return n + " " + (n === 1 ? singular : plural);
}

function wikiSummary(snapshot: Snapshot): string {
    return "Memory · " + count(snapshot.pages.length, "page") + " · revision " + snapshot.revision;
}

/** Report committed effects only. A long run keeps no transcript or unbounded changelog. */
class DreamProgress {
    tokens = 0;
    remaining = 0;
    excluded = 0;
    skipped = 0;
    unchanged = 0;
    oversized = 0;
    rejected = 0;
    failed = 0;
    private consecutiveTimeouts = 0;
    private repeatedSubmission?: {reason: string; count: number};
    private readonly rejections = new Map<string, number>();
    private readonly failureReasons = new Map<string, number>();
    private readonly costs = new WeakMap<HistorySession, number>();
    private committedTokens = 0;
    private learned = 0;
    private changes = 0;
    private readonly titles = new Map<string, string>();

    charge(session: HistorySession, tokens: number): void {
        this.tokens += tokens;
        this.costs.set(session, (this.costs.get(session) ?? 0) + tokens);
    }

    defer(issue: DreamDeferral): void {
        this[issue.kind]++;
        this.consecutiveTimeouts = issue.kind === "failed" && issue.failure === "timeout" ? this.consecutiveTimeouts + 1 : 0;
        if (issue.kind === "failed" && issue.failure === "submission") {
            if (this.repeatedSubmission?.reason === issue.reason) this.repeatedSubmission.count++;
            else this.repeatedSubmission = {reason: issue.reason, count: 1};
        } else this.repeatedSubmission = undefined;
        if ("reason" in issue) {
            const counts = issue.kind === "failed" ? this.failureReasons : this.rejections;
            counts.set(issue.reason, (counts.get(issue.reason) ?? 0) + 1);
        }
    }

    /** A run-wide provider or output problem must not consume the entire backlog. */
    checkHealth(): void {
        if (this.consecutiveTimeouts >= 3) {
            throw new Error("Three sessions timed out in a row. Check the provider before resuming.");
        }
        if (this.repeatedSubmission && this.repeatedSubmission.count >= 5) {
            throw new Error(`Five consecutive invalid model responses (${this.repeatedSubmission.reason}). Check the model and budget before resuming.`);
        }
    }

    committed(session: HistorySession, before: Snapshot, after: Snapshot): void {
        this.consecutiveTimeouts = 0;
        this.repeatedSubmission = undefined;
        this.committedTokens += this.costs.get(session) ?? 0;
        this.learned++;
        const old = new Map(before.pages.map(page => [page.id, page]));
        for (const page of after.pages) {
            const previous = old.get(page.id);
            old.delete(page.id);
            if (!previous) this.note(page.id, "Created: " + page.title);
            else if (previous.title !== page.title) this.note(page.id, "Renamed: " + previous.title + " → " + page.title);
            else if (previous.revision !== page.revision) this.note(page.id, "Updated: " + page.title);
        }
        for (const page of old.values()) this.note(page.id, "Removed: " + page.title);
        if (before.landing !== after.landing) this.note("landing", "Updated landing page");
    }

    private note(id: string, text: string): void {
        this.changes++;
        this.titles.delete(id);
        this.titles.set(id, text);
        if (this.titles.size > 5) this.titles.delete(this.titles.keys().next().value!);
    }

    recent(): string[] {
        return [...this.titles.values()];
    }

    summary(outcome: string): string {
        const reasons = (counts: Map<string, number>) => [...counts].map(([reason, n]) => n + " " + reason).join(", ");
        const uncommitted = this.tokens - this.committedTokens;
        return [outcome, count(this.learned, "session") + " processed", count(this.changes, "memory change"),
            this.unchanged && this.unchanged + " unchanged", this.excluded && this.excluded + " excluded",
            this.skipped && this.skipped + " skipped", this.oversized && this.oversized + " too large",
            this.rejected && `${this.rejected} rejected (${reasons(this.rejections)})`,
            this.failed && `${this.failed} failed (${reasons(this.failureReasons)})`,
            this.remaining && this.remaining + " unfinished",
            this.tokens + " tokens" + (uncommitted ? ` (${uncommitted} on uncommitted sessions)` : "")].filter(Boolean).join(" · ");
    }
}

/** Compact host-only bookkeeping. Do not retain prompts, completions or provider errors. */
class DreamJournal {
    constructor(private readonly store: MemoryStore) {
        store.db.exec(
            "CREATE TABLE IF NOT EXISTS dream_runs (id INTEGER PRIMARY KEY, started INTEGER NOT NULL, result TEXT NOT NULL);" +
            "CREATE TABLE IF NOT EXISTS dream_directories (directory TEXT PRIMARY KEY);"
        );
    }

    sessionDirectories(ctx: ExtensionContext): string[] {
        const manager = ctx.sessionManager;
        const file = manager.getSessionFile();
        if (file) {
            const add = this.store.db.prepare("INSERT OR IGNORE INTO dream_directories VALUES (?)");
            add.run(path.resolve(manager.getSessionDir()));
            add.run(path.dirname(path.resolve(file)));
        }
        const rows = this.store.db.prepare("SELECT directory FROM dream_directories").all() as {directory: string}[];
        return rows.map(({directory}) => directory);
    }

    record(started: number, result: string): void {
        this.store.db.prepare("INSERT INTO dream_runs (started, result) VALUES (?, ?)").run(started, result);
        this.store.db.exec("DELETE FROM dream_runs WHERE id <= (SELECT max(id) - 100 FROM dream_runs)");
    }

    recent(): string[] {
        const rows = this.store.db.prepare("SELECT started, result FROM dream_runs ORDER BY id DESC").all() as
            {started: number; result: string}[];
        return rows.map(({started, result}) => new Date(started).toISOString() + " · " + result);
    }
}
