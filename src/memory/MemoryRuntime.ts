import path from "node:path";
import type {ExtensionContext, UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import {Check} from "typebox/value";
import {ArchiveLock} from "../server/ArchiveLock.js";
import {JsonDefaultsFile} from "../storage/JsonDefaultsFile.js";
import {DreamEditor} from "./DreamEditor.js";
import {collectHistory} from "./MemoryHistory.js";
import {memoryDirectory} from "./MemoryPath.js";
import {MemoryStore} from "./MemoryStore.js";

const settingsSchema = Type.Object({
    enabled: Type.Boolean(),
    model: Type.String({maxLength: 512}),
    thinking: Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    maxTurns: Type.Integer({minimum: 2, maximum: 32}),
}, {additionalProperties: false});
export type MemorySettings = Static<typeof settingsSchema>;

function decode(value: unknown): MemorySettings {
    if (!Check(settingsSchema, value)) throw new Error("Invalid memory settings.");
    return value;
}

/** No schedule or background process: only the confirmed /dreaming command calls dream(). */
export class MemoryRuntime {
    private readonly file: JsonDefaultsFile<MemorySettings>;
    private active?: AbortController;

    constructor(
        private readonly directory = memoryDirectory(),
        private readonly onChange?: () => void,
        private readonly appendUsage?: (record: UsageRecord) => void,
        private readonly editor = new DreamEditor(),
    ) {
        this.file = new JsonDefaultsFile<MemorySettings>(path.join(directory, "settings.json"), "memory settings", decode,
            () => ({enabled: false, model: "", thinking: "medium", maxTurns: 8}));
    }

    settings(): MemorySettings {
        return this.file.load();
    }

    enabled(): boolean {
        // A bad memory file must not prevent unrelated sessions from starting. /memory reports the error.
        try { return this.settings().enabled; } catch { return false; }
    }

    save(settings: MemorySettings): void {
        this.file.save(decode(settings));
        this.cancel();
        this.onChange?.();
    }

    cancel(): void {
        this.active?.abort();
    }

    open(): MemoryStore {
        return new MemoryStore(this.directory);
    }

    status(): string {
        const settings = this.settings();
        if (!settings.enabled) return "Memory disabled.";
        return this.withStore((store) => {
            const current = store.snapshot();
            const last = new DreamJournal(store).recent()[0] ?? "No dreams yet.";
            return ["Memory enabled · " + current.pages.length + " pages · revision " + current.revision,
                "Dream model: " + (settings.model || "not selected"), last].join("\n");
        });
    }

    history(): string[] {
        return this.withStore((store) => new DreamJournal(store).recent());
    }

    withStore<T>(read: (store: MemoryStore) => T): T {
        const store = this.open();
        try { return read(store); } finally { store.close(); }
    }

    async dream(ctx: ExtensionContext, confirmed: MemorySettings): Promise<string> {
        this.checkSettings(confirmed);
        if (this.active) throw new Error("A dream is already running.");
        const lock = new ArchiveLock(path.join(this.directory, "dream.lock"));
        if (!lock.acquire()) throw new Error("A dream is already running in another pi.lot instance.");
        const controller = this.active = new AbortController();
        const signals = [controller.signal, AbortSignal.timeout(10 * 60_000)];
        if (ctx.signal) signals.push(ctx.signal);
        try {
            const store = this.open();
            try {
                return await this.runBatch(ctx, store, confirmed, AbortSignal.any(signals));
            } finally {
                store.close();
            }
        } finally {
            this.active = undefined;
            lock.release();
        }
    }

    private checkSettings(confirmed: MemorySettings): void {
        const current = this.settings();
        if (!current.enabled || !confirmed.enabled) throw new Error("Enable memory first with /memory.");
        if (!current.model) throw new Error("Select a dream model with /dreaming.");
        if (current.model !== confirmed.model || current.thinking !== confirmed.thinking || current.maxTurns !== confirmed.maxTurns) {
            throw new Error("Dream settings changed. Confirm the new settings before running.");
        }
    }

    private async runBatch(ctx: ExtensionContext, store: MemoryStore, settings: MemorySettings, signal: AbortSignal): Promise<string> {
        const journal = new DreamJournal(store);
        let tokens = 0;
        const started = Date.now();
        try {
            signal.throwIfAborted();
            const dirs = journal.sessionDirectories(ctx);
            const {entries, pending, skipped} = await collectHistory(store, dirs, signal, 32_000);
            signal.throwIfAborted();
            this.checkSettings(settings);
            const snapshot = store.snapshot();
            const changes = entries.length || snapshot.pages.length ? await this.editor.propose(
                ctx, settings, snapshot, entries, store.recentLookups(8), signal, (record) => {
                    tokens += record.usage.totalTokens;
                    this.appendUsage?.(record);
                },
            ) : [];
            signal.throwIfAborted();
            this.checkSettings(settings);
            const result = [entries.length + " entries", changes.length + " edits", (pending - entries.length) + " pending",
                skipped + " skipped", tokens + " tokens"].join(" · ");
            store.db.transaction(() => {
                if (entries.length || changes.length) store.publish(snapshot.revision, changes, entries.map((e) => e.source));
                journal.record(started, result);
            }).immediate();
            return result;
        } catch (error) {
            journal.record(started, (signal.aborted ? "Cancelled" : "Failed") + " · " + tokens + " tokens");
            throw error;
        }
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
