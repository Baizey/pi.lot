import fs from "node:fs";
import path from "node:path";
import {SqliteDatabase} from "../storage/sqlite.js";

export type Source = {sessionId: string; entryId: string; fingerprint: string};
export type Page = {id: string; title: string; content: string; revision: number};
export type Snapshot = {revision: number; landing: string; pages: Page[]};
export type Change =
    | {kind: "put"; id?: string; title: string; content: string; sources?: Source[]}
    | {kind: "delete"; id: string; redirectTo?: string}
    | {kind: "landing"; content: string};
type Reference = {id: string; revision: number};
export type Lookup = {
    sessionId: string; callId: string; purpose: string; time: number;
    fetched: Reference[]; cited: Reference[];
    outcome: "answered" | "partial" | "unanswered" | "failed";
};

type WikiValidationRule =
    | "unknown page" | "page count" | "invalid title" | "duplicate title"
    | "malformed link" | "broken link" | "invalid text" | "content length" | "wiki length";

export class WikiValidationError extends Error {
    constructor(readonly rule: WikiValidationRule, message: string, readonly projected?: WikiCapacity) {
        super(message);
    }
}

export class PrivateSourceError extends Error {
    constructor(readonly fields: string[]) {
        super("Source session IDs are private.");
    }
}

export const PAGE_LIMITS = {title: 100, body: 2_500, landing: 5_000} as const;
const MAX_PAGES = 500;
const MAX_CHARACTERS = 500_000;
const MAX_LOOKUPS = 500;
const MAX_PURPOSE = 500;

export function combinedSources(groups: Source[][]): Source[] {
    const distinct = new Map<string, Source>();
    for (const group of groups) {
        for (const source of group) distinct.set(JSON.stringify([source.sessionId, source.entryId, source.fingerprint]), source);
    }
    return [...distinct.values()];
}

export type WikiCapacity = ReturnType<typeof wikiCapacity>;

function budget(used: number, limit: number) {
    return {used, limit, remaining: Math.max(0, limit - used), overBy: Math.max(0, used - limit)};
}

export function pageCharacters(page: {title?: string; content: string}): number {
    return [...(page.title ?? "")].length + [...page.content].length;
}

export function wikiCapacity({pages, landing}: Snapshot) {
    let characters = [...landing].length;
    for (const page of pages) characters += pageCharacters(page);
    return {pages: budget(pages.length, MAX_PAGES), characters: budget(characters, MAX_CHARACTERS)};
}

/** Replay the whole proposal against its base, including forward links and simultaneous renames. */
export function stageChanges(snapshot: Snapshot, changes: Change[]) {
    const revision = snapshot.revision + 1;
    const replacements = new Map<string, Source[]>();
    const original = new Map(snapshot.pages.map(page => [page.id, page]));
    const pages = new Map(original);
    const renames = new Map<string, string>();
    let landing = snapshot.landing;
    let created = 0;
    for (const change of changes) {
        if (change.kind === "landing") {
            landing = change.content;
            continue;
        }
        const existing = change.id === undefined ? undefined : pages.get(change.id);
        if (change.id !== undefined && !existing) throw new WikiValidationError("unknown page", `Unknown memory page ID: ${change.id}`);
        if (change.kind === "delete") {
            if (change.redirectTo) renames.set(existing!.title, change.redirectTo);
            pages.delete(change.id);
            replacements.set(change.id, []);
            continue;
        }
        // A replay at publication must give staged creations the same IDs. Never reuse a deleted ID.
        const id = existing?.id ?? `${revision}:${++created}`;
        pages.set(id, {id, title: change.title, content: change.content, revision: existing?.revision ?? 0});
        if (change.sources !== undefined) replacements.set(id, change.sources.map(checkedSource));
    }

    const titles = new Set<string>();
    for (const page of pages.values()) {
        const {title} = page;
        if (!title || title !== title.trim() || /[\[\]\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(title) || [...title].length > PAGE_LIMITS.title) {
            throw new WikiValidationError("invalid title", `Invalid title ${JSON.stringify(title)}. Use a nonempty, trimmed title of at most ${PAGE_LIMITS.title} characters without brackets or control characters.`);
        }
        if (titles.has(title)) throw new WikiValidationError("duplicate title", `Duplicate memory title: ${title}. Fetch and update the original, merge, or choose a distinct title.`);
        titles.add(title);
        const before = original.get(page.id);
        if (before && before.title !== title) renames.set(before.title, title);
    }

    function linked(text: string, label: string, limit: number): string {
        const content = text.replace(/\[\[([^\[\]]*)\]\]|\[\[|\]\]/g, (_, target: string | undefined) => {
            if (!target) throw new WikiValidationError("malformed link", `Malformed link in ${label}; use [[Page title]].`);
            const title = renames.get(target) ?? target;
            if (!titles.has(title)) throw new WikiValidationError("broken link", `Broken link in ${label}: [[${title}]]. Retarget to an exact surviving title, restore the target or remove the link.`);
            return `[[${title}]]`;
        });
        if (/[\0\p{Cs}]/u.test(content)) throw new WikiValidationError("invalid text", `Invalid text in ${label}. Remove NUL or unpaired surrogate characters.`);
        const size = [...content].length;
        if (size > limit) throw new WikiValidationError("content length",
            `${label} uses ${size}/${limit} characters after link rewrites. Shorten text or links by at least ${size - limit} characters.`);
        return content;
    }

    landing = linked(landing, "Landing page", PAGE_LIMITS.landing);
    const result = Array.from(pages.values(), page => {
        const before = original.get(page.id);
        const content = linked(page.content, page.title, PAGE_LIMITS.body);
        // A page revision identifies the text available to a reader, not its private evidence.
        const unchanged = before && before.title === page.title && before.content === content;
        return {id: page.id, title: page.title, content, revision: unchanged ? page.revision : page.revision + 1};
    });
    const wiki = {revision, landing, pages: result};
    const capacity = wikiCapacity(wiki);
    const {pages: count, characters} = capacity;
    const fixes: string[] = [];
    if (count.overBy) fixes.push(`Proposed ${count.used}/${count.limit} pages. Reuse or merge related pages to free at least ${count.overBy} slots.`);
    if (characters.overBy) fixes.push(`Proposed ${characters.used}/${characters.limit} characters after link rewrites. Cut at least ${characters.overBy} characters of redundancy, not facts.`);
    if (fixes.length) throw new WikiValidationError(count.overBy ? "page count" : "wiki length", fixes.join(" "), capacity);
    return {wiki, capacity, replacements};
}

function checkIdentity(value: string): void {
    if (typeof value !== "string" || !value.trim() || value.length > 512 || /[\0\p{Cs}]/u.test(value)) {
        throw new Error("Invalid memory identity or fingerprint.");
    }
}

function checkedSource({sessionId, entryId, fingerprint}: Source): Source {
    checkIdentity(sessionId);
    checkIdentity(entryId);
    checkIdentity(fingerprint);
    return {sessionId, entryId, fingerprint};
}

/** Short custom IDs are tokens, not arbitrary substrings of ordinary words. */
function privatePatterns(ids: Set<string>, text: string): RegExp[] {
    const folded = text.toLowerCase();
    const patterns: RegExp[] = [];
    for (const id of ids) {
        checkIdentity(id);
        if (!folded.includes(id.toLowerCase())) continue;
        const literal = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const source = id.length < 8 ? "(?<![\\p{L}\\p{N}])" + literal + "(?![\\p{L}\\p{N}])" : literal;
        if (new RegExp(source, "iu").test(text)) patterns.push(new RegExp(source, "giu"));
    }
    return patterns;
}

export class MemoryStore {
    readonly db: SqliteDatabase;
    private readonly checkpoint: ReturnType<SqliteDatabase["prepare"]>;

    constructor(directory: string) {
        const file = path.join(directory, "memory.sqlite");
        const stat = fs.lstatSync(file, {throwIfNoEntry: false});
        if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid memory database file.");
        this.db = SqliteDatabase.open(file);
        try {
            fs.chmodSync(file, 0o600);
            this.db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
            this.db.transaction(() => this.migrate()).immediate();
            this.checkpoint = this.db.prepare("SELECT 1 FROM memory_processed WHERE sessionId=? AND entryId=? AND fingerprint=?");
        } catch (error) {
            this.db.close();
            throw error;
        }
    }

    close(): void {
        this.db.close();
    }

    snapshot(): Snapshot {
        return this.db.transaction(() => {
            const wiki = this.db.prepare("SELECT revision,landing FROM memory_wiki WHERE singleton=1").get() as {revision: number; landing: string};
            const pages = this.db.prepare("SELECT id,title,content,revision FROM memory_pages ORDER BY rowid").all() as Page[];
            return {...wiki, pages};
        })();
    }

    /** Private editor input; never part of a navigation snapshot. */
    sources(pageId: string): Source[] {
        return this.db.prepare(`SELECT sessionId,entryId,fingerprint FROM memory_page_sources
            WHERE pageId=? ORDER BY position`).all(pageId) as Source[];
    }

    publish(base: number, changes: Change[], processed: Source[] = []): Snapshot {
        return this.db.transaction(() => {
            const current = this.snapshot();
            if (current.revision !== base) throw new Error("Stale memory revision; reload the wiki and review the changes again.");
            if (changes.length) this.checkPrivateIds(changes, processed);
            const {wiki: next, replacements} = stageChanges(current, changes);
            this.db.prepare("UPDATE memory_wiki SET revision=?,landing=? WHERE singleton=1").run(next.revision, next.landing);
            if (changes.length) {
                // The deferred page FK keeps omitted evidence intact during title swaps.
                this.db.exec("DELETE FROM memory_pages");
                const insert = this.db.prepare("INSERT INTO memory_pages(id,title,content,revision) VALUES (?,?,?,?)");
                const remember = this.db.prepare("INSERT INTO memory_revisions(id,revision) VALUES (?,?) ON CONFLICT DO NOTHING");
                for (const page of next.pages) {
                    insert.run(page.id, page.title, page.content, page.revision);
                    remember.run(page.id, page.revision);
                }
                const clear = this.db.prepare("DELETE FROM memory_page_sources WHERE pageId=?");
                const add = this.db.prepare(`INSERT INTO memory_page_sources(pageId,position,sessionId,entryId,fingerprint)
                    VALUES (?,?,?,?,?)`);
                for (const [id, sources] of replacements) {
                    clear.run(id);
                    for (const [index, source] of sources.entries()) {
                        add.run(id, index, source.sessionId, source.entryId, source.fingerprint);
                    }
                }
            }
            const mark = this.db.prepare("INSERT INTO memory_processed(sessionId,entryId,fingerprint) VALUES (?,?,?) ON CONFLICT DO NOTHING");
            for (const source of processed) {
                const {sessionId, entryId, fingerprint} = checkedSource(source);
                mark.run(sessionId, entryId, fingerprint);
            }
            return next;
        }).immediate();
    }

    processed(source: Source): boolean {
        return Boolean(this.checkpoint.get(source.sessionId, source.entryId, source.fingerprint));
    }

    recordLookup(lookup: Lookup): void {
        checkIdentity(lookup.sessionId);
        checkIdentity(lookup.callId);
        if (!Number.isSafeInteger(lookup.time) || lookup.time < 0) throw new Error("Invalid memory lookup time.");
        const purpose = [...lookup.purpose.slice(0, MAX_PURPOSE * 2)].slice(0, MAX_PURPOSE).join("");
        this.db.transaction(() => {
            const {lastInsertRowid} = this.db.prepare(`INSERT INTO memory_lookups(sessionId,callId,purpose,time,outcome)
                VALUES (?,?,?,?,?)`).run(lookup.sessionId, lookup.callId, purpose, lookup.time, lookup.outcome);
            const insert = this.db.prepare(`INSERT INTO memory_lookup_pages(lookup,kind,id,revision)
                VALUES (?,?,?,?) ON CONFLICT(lookup,kind,id) DO NOTHING`);
            const fetched = new Map<string, number>();
            for (const {id, revision} of lookup.fetched) {
                if (fetched.has(id) && fetched.get(id) !== revision) throw new Error("Conflicting page revisions in one memory lookup.");
                fetched.set(id, revision);
                if (fetched.size > MAX_PAGES) throw new Error("Too many pages in one memory lookup.");
                insert.run(lastInsertRowid, "fetched", id, revision);
            }
            for (const {id, revision} of lookup.cited) {
                if (fetched.get(id) !== revision) throw new Error("Memory citation does not match a fetched page revision.");
                insert.run(lastInsertRowid, "cited", id, revision);
            }
            this.db.prepare(`DELETE FROM memory_lookups WHERE seq IN (
                SELECT seq FROM memory_lookups ORDER BY time DESC,seq DESC LIMIT -1 OFFSET ?
            )`).run(MAX_LOOKUPS);
        }).immediate();
    }

    recentLookups(limit: number): Lookup[] {
        if (limit <= 0) return [];
        return this.db.transaction(() => {
            const rows = this.db.prepare(`SELECT seq,sessionId,callId,purpose,time,outcome FROM memory_lookups
                ORDER BY time DESC,seq DESC LIMIT ?`).all(Math.min(limit, MAX_LOOKUPS)) as
                {seq: number; sessionId: string; callId: string; purpose: string; time: number; outcome: Lookup["outcome"]}[];
            const refs = this.db.prepare("SELECT id,revision FROM memory_lookup_pages WHERE lookup=? AND kind=? ORDER BY rowid");
            return rows.map(({seq, ...lookup}) => ({...lookup,
                fetched: refs.all(seq, "fetched") as Reference[], cited: refs.all(seq, "cited") as Reference[]}));
        })();
    }

    /** Use all prior sources, including pages fetched but not cited by the editor. */
    private privateIds(extra: Source[] = []): Set<string> {
        const ids = this.db.prepare(`SELECT sessionId FROM memory_page_sources
            UNION SELECT sessionId FROM memory_processed`).pluck().all() as string[];
        return new Set([...ids, ...extra.map(source => source.sessionId)]);
    }

    /** Preflight drafts before review; publish repeats this check inside the write transaction. */
    checkPrivateIds(changes: Change[], processed: Source[]): void {
        const ids = this.privateIds(processed);
        const fields = new Map<string, string>();
        let edit = 0;
        for (const change of changes) {
            // Merge deletions have no submitted text or independent edit index.
            if (change.kind === "delete") continue;
            fields.set(`edits[${edit}].content`, change.content);
            if (change.kind === "put") {
                fields.set(`edits[${edit}].title`, change.title);
                for (const source of change.sources ?? []) ids.add(source.sessionId);
            }
            edit++;
        }
        const patterns = privatePatterns(ids, [...fields.values()].join("\0"));
        if (patterns.length) {
            const matches = [...fields].filter(([, text]) => patterns.some(pattern => text.search(pattern) >= 0));
            throw new PrivateSourceError(matches.map(([field]) => field));
        }
    }

    /** The old editor could write source references as prose. Migrate those too, not just its JSON. */
    private redactLegacyReferences(): void {
        const wiki = this.snapshot();
        const patterns = privatePatterns(this.privateIds(), [wiki.landing, ...wiki.pages.flatMap(p => [p.title, p.content])].join("\0"));
        if (!patterns.length) return;
        const redact = (text: string) => patterns.reduce((value, pattern) => value.replace(pattern, "…"), text);
        const titles = new Set(wiki.pages.map(page => page.title));
        const names = new Map<string, string>();
        for (const page of wiki.pages) {
            const clean = redact(page.title);
            if (clean === page.title) continue;
            let name = clean;
            for (let n = 2; titles.has(name); n++) {
                const suffix = " " + n;
                name = [...clean].slice(0, PAGE_LIMITS.title - suffix.length).join("") + suffix;
            }
            names.set(page.title, name);
            titles.add(name);
        }
        const rewrite = (text: string) => redact(text.replace(/\[\[([^\[\]]+)\]\]/g,
            (link, target: string) => names.has(target) ? "[[" + names.get(target) + "]]" : link));
        this.publish(wiki.revision, [
            {kind: "landing", content: rewrite(wiki.landing)},
            ...wiki.pages.map(({id, title, content}): Change => ({
                kind: "put", id, title: names.get(title) ?? title, content: rewrite(content),
            })),
        ]);
    }

    private migrate(): void {
        const version = this.db.prepare("PRAGMA user_version").pluck().get();
        if (version === 3) return;
        if (version !== 0 && version !== 1 && version !== 2) throw new Error(`Unsupported memory database version: ${version}`);
        if (version === 0) {
            this.db.exec(`
                CREATE TABLE memory_wiki(singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL, landing TEXT NOT NULL);
                INSERT INTO memory_wiki VALUES (1,0,'');
                CREATE TABLE memory_pages(
                    id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
                    revision INTEGER NOT NULL, sources TEXT NOT NULL CHECK(json_valid(sources))
                );
                CREATE TABLE memory_processed(
                    sessionId TEXT NOT NULL, entryId TEXT NOT NULL, fingerprint TEXT NOT NULL,
                    PRIMARY KEY(sessionId,entryId,fingerprint)
                ) WITHOUT ROWID;
                PRAGMA user_version=1;
            `);
        }
        // A pinned reader can finish after a rename or deletion. Retain revision keys, not old page bodies.
        if (version < 2) this.db.exec(`
            CREATE TABLE memory_revisions(id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(id,revision)) WITHOUT ROWID;
            INSERT INTO memory_revisions SELECT id,revision FROM memory_pages;
            CREATE TABLE memory_lookups(
                seq INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, callId TEXT NOT NULL, purpose TEXT NOT NULL,
                time INTEGER NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('answered','partial','unanswered','failed'))
            );
            CREATE TABLE memory_lookup_pages(
                lookup INTEGER NOT NULL REFERENCES memory_lookups(seq) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK(kind IN ('fetched','cited')), id TEXT NOT NULL, revision INTEGER NOT NULL,
                PRIMARY KEY(lookup,kind,id), FOREIGN KEY(id,revision) REFERENCES memory_revisions(id,revision)
            );
            PRAGMA user_version=2;
        `);
        if (this.db.prepare("SELECT 1 FROM memory_pages WHERE json_type(sources) <> 'array' LIMIT 1").get()) {
            throw new Error("Invalid memory page sources.");
        }
        // Preserve the full legacy array, including ordering and repeated references.
        this.db.exec(`
            CREATE TABLE memory_page_sources(
                pageId TEXT NOT NULL REFERENCES memory_pages(id) DEFERRABLE INITIALLY DEFERRED,
                position INTEGER NOT NULL, sessionId TEXT NOT NULL, entryId TEXT NOT NULL, fingerprint TEXT NOT NULL,
                PRIMARY KEY(pageId,position)
            ) WITHOUT ROWID;
            CREATE INDEX memory_page_sources_session ON memory_page_sources(sessionId);
            INSERT INTO memory_page_sources(pageId,position,sessionId,entryId,fingerprint)
                SELECT p.id,s.key,json_extract(s.value,'$.sessionId'),json_extract(s.value,'$.entryId'),json_extract(s.value,'$.fingerprint')
                FROM memory_pages p, json_each(p.sources) s;
            ALTER TABLE memory_pages DROP COLUMN sources;
            PRAGMA user_version=3;
        `);
        if (version !== 0) this.redactLegacyReferences();
    }
}
