import path from "node:path";
import type {ExtensionContext, UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import {Check} from "typebox/value";
import {ArchiveLock} from "../server/ArchiveLock.js";
import {JsonDefaultsFile} from "../storage/JsonDefaultsFile.js";
import {DreamCompressor, needsCompression} from "./DreamCompressor.js";
import {DreamEditor} from "./DreamEditor.js";
import {DreamSessionLog, type SessionOutcome} from "./DreamSessionLog.js";
import {DreamReaders, dreamDeferral, type DreamDeferral} from "./DreamReaders.js";
import {discoverHistory, type HistorySession, readHistorySession, verifyHistorySession} from "./MemoryHistory.js";
import {memoryDirectory} from "./MemoryPath.js";
import {AUTO_SUBAGENT_MODEL} from "../subagents/SubagentDefaults.js";
import {MemoryStore, wikiCapacity, type Snapshot} from "./MemoryStore.js";

export const MAX_DREAM_READERS = 8;
const DEFAULT_READERS = 4;
const settingsSchema = Type.Object({
    model: Type.String({maxLength: 512}),
    thinking: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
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
    // Drop retired settings on read so existing model and reader choices survive the upgrade.
    if (value && typeof value === "object") {
        const settings: Record<string, unknown> = {readers: DEFAULT_READERS, ...value};
        if (typeof settings.enabled === "boolean") delete settings.enabled;
        delete settings.maxTurns;
        value = settings;
    }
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
            () => ({model: AUTO_SUBAGENT_MODEL, thinking: "medium", readers: DEFAULT_READERS}));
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
        if (current.model !== settings.model || current.thinking !== settings.thinking || current.readers !== settings.readers) {
            throw new Error("Dream settings changed. Run again to use the new settings.");
        }
    }

    private async processHistory(ctx: ExtensionContext, store: MemoryStore, run: DreamRun, signal: AbortSignal): Promise<string> {
        const journal = new DreamJournal(store);
        const progress = new DreamProgress();
        const scan = (phase: string) => run.report?.({phase});
        let failure: unknown;
        try {
            signal.throwIfAborted();
            scan("Scanning saved sessions");
            const inventory = await discoverHistory(store, journal.sessionDirectories(ctx), signal, scan);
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
        journal.record(progress.started, summary);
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
            if (!entries.length) return {entries, observations: []};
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
                const log = new DreamSessionLog(this.directory, progress.started, settings.model, completed + 1,
                    () => progress.responses(session));
                let outcome: SessionOutcome = "stopped";
                let compressing = false;
                try {
                    const reading = await readers.take(session);
                    if (!reading.entries.length) {
                        progress.unchanged++;
                        outcome = "unchanged";
                    } else {
                        // A queued observation is not a wiki edit. Only this writer sees the latest
                        // snapshot and its private sources, after every earlier session has settled.
                        await verifyHistorySession(store, session, readers.signal);
                        this.checkSettings(run);
                        let snapshot = store.snapshot();
                        const sources = reading.entries.map(entry => entry.source);
                        const capacity = wikiCapacity(snapshot);
                        if (reading.observations.length && needsCompression(capacity)) {
                            compressing = true;
                            const charge = usage(session);
                            let tokens = 0;
                            const compact = await new DreamCompressor().compress(ctx, settings, {wiki: snapshot, capacity}, store,
                                sources, readers.signal, record => {
                                    tokens += record.usage.totalTokens;
                                    charge(record);
                                }, report);
                            compressing = false;
                            await verifyHistorySession(store, session, readers.signal);
                            readers.signal.throwIfAborted();
                            this.checkSettings(run);
                            // Maintenance is independent of the pending session. Never checkpoint its evidence here.
                            const compressed = store.publish(snapshot.revision, compact);
                            progress.compressed(session, snapshot, compressed, tokens);
                            snapshot = compressed;
                        }
                        const hints = lookups.filter(lookup => lookup.sessionId === session.sessionId).slice(0, 8);
                        const changes = await this.editor.propose(ctx, settings, snapshot, reading, hints,
                            readers.signal, usage(session), {
                                report, sourcesFor: id => store.sources(id),
                                checkPrivateIds: draft => store.checkPrivateIds(draft, sources),
                                onDraft: event => log.draft(event),
                            });
                        await verifyHistorySession(store, session, readers.signal);
                        this.checkSettings(run);
                        const next = store.publish(snapshot.revision, changes, sources);
                        outcome = "committed";
                        progress.committed(session, snapshot, next);
                    }
                } catch (error) {
                    readers.signal.throwIfAborted();
                    const deferred = dreamDeferral(error);
                    if (!deferred) throw error;
                    progress.defer(deferred);
                    outcome = deferred;
                    // A blocked wiki is shared by the entire queue. Do not retry the walk for every waiting session.
                    if (compressing) throw new Error("Memory compression failed. Sessions remain pending.", {cause: error});
                } finally {
                    log.finish(outcome === "stopped" && signal.aborted ? "cancelled" : outcome);
                }
                progress.remaining--;
                if (progress.remaining) progress.checkHealth();
            }
        } finally {
            // No reader may outlive its SQLite handle, session usage sink or exclusive writer lock.
            await readers.close();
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
    readonly started = Date.now();
    tokens = 0;
    remaining = 0;
    skipped = 0;
    unchanged = 0;
    oversized = 0;
    rejected = 0;
    failed = 0;
    private consecutiveTimeouts = 0;
    private repeatedSubmission?: {reason: string; count: number};
    private readonly rejections = new Map<string, number>();
    private readonly failureReasons = new Map<string, number>();
    private readonly costs = new WeakMap<HistorySession, {tokens: number; responses: number}>();
    private committedTokens = 0;
    private learned = 0;
    private compressions = 0;
    private changes = 0;
    private readonly titles = new Map<string, string>();

    charge(session: HistorySession, tokens: number): void {
        this.tokens += tokens;
        const cost = this.costs.get(session) ?? {tokens: 0, responses: 0};
        cost.tokens += tokens;
        cost.responses++;
        this.costs.set(session, cost);
    }

    responses(session: HistorySession): number {
        return this.costs.get(session)?.responses ?? 0;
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
            throw new Error(`Five consecutive invalid model responses (${this.repeatedSubmission.reason}). Check the model before resuming.`);
        }
    }

    committed(session: HistorySession, before: Snapshot, after: Snapshot): void {
        this.consecutiveTimeouts = 0;
        this.repeatedSubmission = undefined;
        this.committedTokens += this.costs.get(session)?.tokens ?? 0;
        this.learned++;
        this.changed(before, after);
    }

    compressed(session: HistorySession, before: Snapshot, after: Snapshot, tokens: number): void {
        this.compressions++;
        this.committedTokens += tokens;
        this.costs.get(session)!.tokens -= tokens;
        this.changed(before, after);
    }

    private changed(before: Snapshot, after: Snapshot): void {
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
            this.compressions && count(this.compressions, "compression"),
            this.unchanged && this.unchanged + " unchanged",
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
