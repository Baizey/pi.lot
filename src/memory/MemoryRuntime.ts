import path from "node:path";
import type {ExtensionContext, UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import {Check} from "typebox/value";
import {ArchiveLock} from "../server/ArchiveLock.js";
import {JsonDefaultsFile} from "../storage/JsonDefaultsFile.js";
import {DreamEditor, DreamRejected} from "./DreamEditor.js";
import {discoverHistory, HistoryUnavailable, readHistorySession, verifyHistorySession} from "./MemoryHistory.js";
import {SessionTooLarge} from "./MemoryAgent.js";
import {memoryDirectory} from "./MemoryPath.js";
import {AUTO_SUBAGENT_MODEL} from "../subagents/SubagentDefaults.js";
import {MemoryStore, PrivateSourceError, type Snapshot} from "./MemoryStore.js";

const settingsSchema = Type.Object({
    model: Type.String({maxLength: 512}),
    thinking: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    maxTurns: Type.Integer({minimum: 2, maximum: 32}),
}, {additionalProperties: false});
export type MemorySettings = Static<typeof settingsSchema>;

export type DreamRun = {
    settings: MemorySettings;
    model: string;
    signal?: AbortSignal;
    report?: (message: string) => void;
};

function decode(value: unknown): MemorySettings {
    // Older files stored a lookup switch and used an empty model until a user picked one.
    if (value && typeof value === "object" && "enabled" in value && typeof value.enabled === "boolean") {
        const {enabled, ...settings} = value;
        value = settings;
    }
    if (!Check(settingsSchema, value)) throw new Error("Invalid dream settings.");
    return {...value, model: value.model || AUTO_SUBAGENT_MODEL};
}

/** No schedule or background process: only the explicit /dreaming command calls dream(). */
export class MemoryRuntime {
    private readonly file: JsonDefaultsFile<MemorySettings>;
    private active?: AbortController;

    constructor(
        private readonly directory = memoryDirectory(),
        private readonly appendUsage?: (record: UsageRecord) => void,
        private readonly editor = new DreamEditor(),
    ) {
        this.file = new JsonDefaultsFile<MemorySettings>(path.join(directory, "settings.json"), "memory settings", decode,
            () => ({model: AUTO_SUBAGENT_MODEL, thinking: "medium", maxTurns: 8}));
    }

    settings(): MemorySettings {
        return this.file.load();
    }

    save(settings: MemorySettings): void {
        this.file.save(decode(settings));
        this.cancel();
    }

    cancel(): void {
        this.active?.abort();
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
        if (this.active) throw new Error("A dream is already running.");
        const lock = new ArchiveLock(path.join(this.directory, "dream.lock"));
        if (!lock.acquire()) throw new Error("A dream is already running in another pi.lot instance.");
        const controller = this.active = new AbortController();
        const signals = [controller.signal];
        if (ctx.signal) signals.push(ctx.signal);
        if (run.signal) signals.push(run.signal);
        try {
            const store = this.open();
            try {
                return await this.processHistory(ctx, store, run, AbortSignal.any(signals));
            } finally {
                store.close();
            }
        } finally {
            this.active = undefined;
            lock.release();
        }
    }

    private checkSettings({settings, model}: DreamRun): void {
        const current = this.settings();
        if (!model || model === AUTO_SUBAGENT_MODEL || (settings.model !== AUTO_SUBAGENT_MODEL && settings.model !== model)) {
            throw new Error("Dream model not resolved.");
        }
        if (current.model !== settings.model || current.thinking !== settings.thinking || current.maxTurns !== settings.maxTurns) {
            throw new Error("Dream settings changed. Run again to use the new settings.");
        }
    }

    private async processHistory(ctx: ExtensionContext, store: MemoryStore, run: DreamRun, signal: AbortSignal): Promise<string> {
        const journal = new DreamJournal(store);
        const started = Date.now();
        const progress = new DreamProgress();
        const settings = {...run.settings, model: run.model};
        const usage = (record: UsageRecord) => {
            progress.tokens += record.usage.totalTokens;
            this.appendUsage?.(record);
        };
        let failure: unknown;
        try {
            signal.throwIfAborted();
            run.report?.("Scanning saved sessions");
            const inventory = await discoverHistory(store, journal.sessionDirectories(ctx), signal, run.report);
            progress.excluded = inventory.excluded;
            progress.skipped = inventory.skipped - inventory.oversized;
            progress.oversized = inventory.oversized;
            progress.unchanged = inventory.unchanged;
            progress.remaining = inventory.sessions.length;
            const lookups = store.recentLookups(500);
            for (const [index, session] of inventory.sessions.entries()) {
                signal.throwIfAborted();
                const report = (phase: string) => run.report?.(
                    `${phase} · session ${index + 1}/${inventory.sessions.length} · ${progress.tokens.toLocaleString()} tokens`,
                );
                report("Reading");
                try {
                    const entries = await readHistorySession(store, session, signal);
                    if (!entries.some(entry => !entry.processed)) {
                        progress.unchanged++;
                    } else {
                        signal.throwIfAborted();
                        this.checkSettings(run);
                        const snapshot = store.snapshot();
                        // A lookup is a clue about this conversation, not corroborating evidence.
                        const hints = lookups.filter(lookup => lookup.sessionId === session.sessionId).slice(0, 8);
                        report("Learning");
                        const changes = await this.editor.propose(ctx, settings, snapshot, entries, hints, signal,
                            usage, report, id => store.sources(id));
                        await verifyHistorySession(store, session, signal);
                        this.checkSettings(run);
                        const next = store.publish(snapshot.revision, changes, entries.map(entry => entry.source));
                        progress.committed(snapshot, next);
                    }
                } catch (error) {
                    signal.throwIfAborted();
                    if (error instanceof SessionTooLarge || (error instanceof HistoryUnavailable && error.tooLarge)) progress.oversized++;
                    else if (error instanceof DreamRejected || error instanceof PrivateSourceError) progress.rejected++;
                    else if (error instanceof HistoryUnavailable) progress.skipped++;
                    else throw error;
                }
                progress.remaining--;
            }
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
    private learned = 0;
    private changes = 0;
    private readonly titles = new Map<string, string>();

    committed(before: Snapshot, after: Snapshot): void {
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
        return [outcome, count(this.learned, "session") + " processed", count(this.changes, "memory change"),
            this.unchanged && this.unchanged + " unchanged", this.excluded && this.excluded + " excluded",
            this.skipped && this.skipped + " skipped", this.oversized && this.oversized + " too large",
            this.rejected && this.rejected + " rejected", this.remaining && this.remaining + " not reached",
            this.tokens + " tokens"].filter(Boolean).join(" · ");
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
