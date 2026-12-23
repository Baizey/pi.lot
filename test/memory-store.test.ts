import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {test, type TestContext} from "node:test";
import {stageChanges, MemoryStore, WikiValidationError, type Change, type Lookup, type Source} from "../src/memory/MemoryStore.js";
import {SqliteDatabase} from "../src/storage/sqlite.js";
import {mockIsolatedDatabaseOpens} from "./fixtures/IsolatedTestDatabase.js";

const source: Source = {sessionId: "session", entryId: "entry", fingerprint: "original"};
const lookup: Lookup = {sessionId: "worker", callId: "call", purpose: "why?", time: 12, outcome: "unanswered", fetched: [], cited: []};

function fixture(t: TestContext) {
    mockIsolatedDatabaseOpens(t);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-memory-"));
    const handles = new Set<MemoryStore>();
    t.after(() => {
        for (const handle of handles) handle.close();
        fs.rmSync(directory, {recursive: true, force: true});
    });
    return {
        file: path.join(directory, "memory.sqlite"),
        open() {
            const handle = new MemoryStore(directory);
            handles.add(handle);
            return handle;
        },
        close(handle: MemoryStore) {
            handle.close();
            handles.delete(handle);
        },
    };
}

test("version 1 pages, source evidence and checkpoints survive both migrations and reopen; reject future versions", t => {
    const f = fixture(t);
    const db = SqliteDatabase.open(f.file);
    try {
        db.exec(`
            CREATE TABLE memory_wiki(singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL, landing TEXT NOT NULL);
            CREATE TABLE memory_pages(id TEXT PRIMARY KEY, title TEXT NOT NULL UNIQUE, content TEXT NOT NULL, revision INTEGER NOT NULL, sources TEXT NOT NULL);
            CREATE TABLE memory_processed(sessionId TEXT, entryId TEXT, fingerprint TEXT, PRIMARY KEY(sessionId,entryId,fingerprint)) WITHOUT ROWID;
            INSERT INTO memory_wiki VALUES (1,9,'[[Archive]]');
            INSERT INTO memory_processed VALUES ('session','entry','original');
            PRAGMA user_version=1;
        `);
        db.prepare("INSERT INTO memory_pages VALUES ('stable','Archive','history',3,?)").run(JSON.stringify([source]));
    } finally { db.close(); }

    const store = f.open();
    assert.equal(store.db.prepare("PRAGMA user_version").pluck().get(), 3);
    assert.equal(store.processed(source), true);
    const ref = {id: "stable", revision: 3};
    const before = store.snapshot();
    assert.deepEqual(before, {revision: 9, landing: "[[Archive]]", pages: [{...ref, title: "Archive", content: "history"}]});
    assert.deepEqual(store.sources(ref.id), [source]);
    const usage = {...lookup, fetched: [ref]};
    store.recordLookup(usage);
    f.close(store);
    const reopened = f.open();
    assert.deepEqual(reopened.snapshot(), before);
    assert.deepEqual(reopened.sources(ref.id), [source]);
    assert.deepEqual(reopened.recentLookups(1), [usage]);
    reopened.db.exec("PRAGMA user_version=88");
    f.close(reopened);
    assert.throws(f.open, /Unsupported memory database version: 88/);
    const check = SqliteDatabase.open(f.file, true);
    try {
        assert.equal(check.prepare("PRAGMA user_version").pluck().get(), 88);
        assert.equal(check.prepare("SELECT title FROM memory_pages").pluck().get(), "Archive");
    } finally { check.close(); }
});

function seedVersionTwo(file: string, evidence: string) {
    const db = SqliteDatabase.open(file);
    try {
        db.exec(`
            CREATE TABLE memory_wiki(singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL, landing TEXT NOT NULL);
            CREATE TABLE memory_pages(id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
                revision INTEGER NOT NULL, sources TEXT NOT NULL CHECK(json_valid(sources)));
            CREATE TABLE memory_processed(sessionId TEXT, entryId TEXT, fingerprint TEXT, PRIMARY KEY(sessionId,entryId,fingerprint)) WITHOUT ROWID;
            CREATE TABLE memory_revisions(id TEXT, revision INTEGER, PRIMARY KEY(id,revision)) WITHOUT ROWID;
            CREATE TABLE memory_lookups(seq INTEGER PRIMARY KEY, sessionId TEXT, callId TEXT, purpose TEXT, time INTEGER, outcome TEXT);
            CREATE TABLE memory_lookup_pages(lookup INTEGER, kind TEXT, id TEXT, revision INTEGER, PRIMARY KEY(lookup,kind,id));
            INSERT INTO memory_wiki VALUES (1,9,'[[Archive]]');
            INSERT INTO memory_processed VALUES ('session','entry','original');
            INSERT INTO memory_revisions VALUES ('stable',2),('stable',3),('empty',1);
            INSERT INTO memory_lookups VALUES (1,'worker','call','why?',12,'unanswered');
            INSERT INTO memory_lookup_pages VALUES (1,'fetched','stable',2);
            INSERT INTO memory_pages VALUES ('empty','Empty','',1,'[]');
            PRAGMA user_version=2;
        `);
        db.prepare("INSERT INTO memory_pages VALUES ('stable','Archive','history',3,?)").run(evidence);
    } finally { db.close(); }
}

test("version 2 normalizes ordered evidence without exposing it or dropping lookup history", t => {
    const f = fixture(t);
    const evidence = [source, {...source, sessionId: "another", fingerprint: "different"}, source];
    seedVersionTwo(f.file, JSON.stringify(evidence));
    const store = f.open();
    assert.deepEqual(store.db.prepare("SELECT name FROM pragma_table_info('memory_pages')").pluck().all(),
        ["id", "title", "content", "revision"]);
    assert.deepEqual(store.sources("empty"), []);
    assert.deepEqual(store.sources("stable"), evidence);
    assert.deepEqual(store.snapshot(), {revision: 9, landing: "[[Archive]]", pages: [
        {id: "empty", title: "Empty", content: "", revision: 1},
        {id: "stable", title: "Archive", content: "history", revision: 3},
    ]});
    assert.equal(store.processed(source), true);
    const next = store.publish(9, [{kind: "put", id: "stable", title: "Renamed", content: "updated"}]);
    f.close(store);
    const reopened = f.open();
    assert.equal(next.landing, "[[Renamed]]");
    assert.deepEqual(reopened.snapshot(), next);
    assert.deepEqual(reopened.sources("stable"), evidence);
    assert.deepEqual(reopened.recentLookups(1), [{...lookup, fetched: [{id: "stable", revision: 2}]}]);
});

test("version 2 preserves wiki text, revisions and links even when a session ID matches ordinary prose", t => {
    const f = fixture(t);
    const ref = {...source, sessionId: "archive"};
    seedVersionTwo(f.file, JSON.stringify([ref]));
    const db = SqliteDatabase.open(f.file);
    try {
        db.exec(`
            UPDATE memory_pages SET content='Archive preferences for each session.' WHERE id='stable';
            UPDATE memory_pages SET content='See [[Archive]]' WHERE id='empty';
        `);
    } finally { db.close(); }
    const store = f.open();
    const wiki = store.snapshot();
    assert.deepEqual(wiki, {revision: 9, landing: "[[Archive]]", pages: [
        {id: "empty", title: "Empty", content: "See [[Archive]]", revision: 1},
        {id: "stable", title: "Archive", content: "Archive preferences for each session.", revision: 3},
    ]});
    assert.deepEqual(store.sources("stable"), [ref]);
    f.close(store);
    assert.deepEqual(f.open().snapshot(), wiki);
});

test("an incomplete source rolls back the migration instead of dropping legacy evidence", t => {
    const f = fixture(t);
    const legacy = JSON.stringify([source, {sessionId: "incomplete"}]);
    seedVersionTwo(f.file, legacy);
    assert.throws(f.open, /NOT NULL/);
    const db = SqliteDatabase.open(f.file, true);
    try {
        assert.equal(db.prepare("PRAGMA user_version").pluck().get(), 2);
        assert.equal(db.prepare("SELECT sources FROM memory_pages WHERE id='stable'").pluck().get(), legacy);
        assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_page_sources'").get(), undefined);
    } finally { db.close(); }
});

test("staging is pure and replayable, updates all incoming links once and preserves omitted sources", t => {
    const store = fixture(t).open();
    const empty = store.snapshot();
    assert.deepEqual(empty, {revision: 0, landing: "", pages: []});
    const changes: Change[] = [
        {kind: "landing", content: "[[One]] and [[Two]]"},
        {kind: "put", title: "Index", content: "[[One]] [[Two]] [[One]]"},
        {kind: "put", title: "One", content: "self: [[One]]", sources: [source]},
        {kind: "put", title: "Two", content: "plain"},
        {kind: "put", title: "Unrelated", content: "One"},
    ];
    const {wiki: staged} = stageChanges(empty, changes);
    assert.deepEqual(empty.pages, []);
    assert.deepEqual(store.publish(0, changes, [source]), staged);
    const before = store.snapshot();
    assert.deepEqual(before, staged);
    const [index, one, two, untouched] = before.pages;
    assert.deepEqual(one, {id: one.id, title: "One", content: "self: [[One]]", revision: 1});
    assert.deepEqual(store.sources(one.id), [source]);
    const rename: Change[] = [
        {kind: "put", id: one.id, title: "Two", content: one.content},
        {kind: "put", id: two.id, title: "One", content: two.content},
    ];
    const {wiki: next} = stageChanges(before, rename);
    assert.deepEqual(before, staged);
    assert.equal(next.landing, "[[Two]] and [[One]]");
    assert.deepEqual(next.pages, [
        {...index, revision: 2, content: "[[Two]] [[One]] [[Two]]"},
        {...one, title: "Two", revision: 2, content: "self: [[Two]]"},
        {...two, title: "One", revision: 2}, untouched,
    ]);
    store.publish(before.revision, rename);
    assert.deepEqual(store.snapshot(), next);
    assert.deepEqual(store.sources(one.id), [source]);
    assert.deepEqual(store.sources(two.id), []);
    const cleared = store.publish(next.revision, [{kind: "put", id: one.id, title: "Two", content: next.pages[1].content, sources: []}]);
    assert.deepEqual(cleared.pages, next.pages);
    assert.deepEqual(store.sources(one.id), []);
});

test("metadata-only replacements are atomic with checkpoints; deleting the page removes private sources", t => {
    const store = fixture(t).open();
    const put = {kind: "put", title: "A", content: "fact"} as const;
    const created = store.publish(0, [{...put, sources: [source]}], [source]);
    const {id} = created.pages[0];
    const changed = {...source, fingerprint: "changed"};
    const update = {...put, id, sources: [changed]};
    assert.throws(() => store.publish(created.revision, [update], [changed, {...source, fingerprint: ""}]), /fingerprint/);
    assert.deepEqual(store.snapshot(), created);
    assert.deepEqual(store.sources(id), [source]);
    assert.equal(store.processed(changed), false);
    const updated = store.publish(created.revision, [update], [changed]);
    assert.deepEqual(updated, {...created, revision: created.revision + 1});
    assert.deepEqual(store.sources(id), [changed]);
    assert.throws(() => store.publish(updated.revision, [{...update, sources: [{...changed, entryId: ""}]}]), /identity/);
    assert.deepEqual(store.sources(id), [changed]);
    store.publish(updated.revision, [{kind: "delete", id}]);
    assert.deepEqual(store.sources(id), []);
    assert.equal(store.processed(changed), true);
    assert.equal(store.processed(source), true);
});

test("source and checkpoint IDs do not reserve words in page titles, links or bodies", t => {
    const store = fixture(t).open();
    const prior = {...source, sessionId: "calendar"};
    const first = store.publish(0, [{kind: "put", title: "Calendar", content: "Work calendars", sources: [prior]}], [source]);
    const id = first.pages[0].id;
    const content = "During each session, use the shared Calendar.";
    const wiki = store.publish(first.revision, [
        {kind: "put", id, title: "Calendar", content},
        {kind: "landing", content: "[[Calendar]]"},
    ]);
    assert.equal(wiki.pages[0].content, content);
    assert.equal(wiki.landing, "[[Calendar]]");
    assert.deepEqual(store.sources(id), [prior]);
    assert.ok(store.processed(source));
});

test("a reader sees only committed snapshots and competing writers cannot publish stale evidence", t => {
    const f = fixture(t);
    const writer = f.open();
    const reader = f.open();
    const base = reader.snapshot();
    const changes: Change[] = [{kind: "put", title: "A", content: "fact", sources: [source]}, {kind: "landing", content: "[[A]]"}];
    assert.throws(() => writer.db.transaction(() => {
        writer.publish(base.revision, changes, [source]);
        assert.equal(writer.processed(source), true);
        const {id} = writer.snapshot().pages[0];
        assert.deepEqual(writer.sources(id), [source]);
        assert.deepEqual(reader.sources(id), []);
        assert.deepEqual(reader.snapshot(), base);
        assert.equal(reader.processed(source), false);
        throw new Error("interrupted before commit");
    }).immediate(), /interrupted before commit/);
    assert.deepEqual(writer.snapshot(), base);
    assert.equal(writer.processed(source), false);
    writer.publish(base.revision, changes, [source]);
    const changed = {...source, fingerprint: "changed"};
    assert.throws(() => reader.publish(base.revision, [{kind: "landing", content: "stale"}], [changed]), /Stale/);
    assert.deepEqual(reader.snapshot(), stageChanges(base, changes).wiki);
    assert.equal(writer.processed(changed), false);
    assert.equal(reader.processed(source), true);
});

test("checkpoint-only batches persist exact fingerprints and roll back all progress on error", t => {
    const f = fixture(t);
    const store = f.open();
    store.publish(0, [], [source, source]);
    const base = store.snapshot();
    const changed = {...source, fingerprint: "changed"};
    assert.equal(store.processed(changed), false);
    assert.equal(store.processed({...source, sessionId: "other"}), false);
    assert.equal(store.processed({...source, entryId: "other"}), false);
    assert.throws(() => store.publish(base.revision, [{kind: "landing", content: "oops"}], [changed, {...source, fingerprint: ""}]), /fingerprint/);
    assert.deepEqual(store.snapshot(), base);
    assert.equal(store.processed(changed), false);
    store.publish(base.revision, [], [changed]);
    f.close(store);
    const reopened = f.open();
    assert.equal(reopened.processed(changed), true);
    assert.equal(reopened.processed(source), true, "different versions of one entry retain independent checkpoints");
    assert.deepEqual(reopened.snapshot().pages, []);
});

test("wiki validation rules identify failures without including submitted text", () => {
    const base = {revision: 0, landing: "", pages: []};
    const cases: [string, WikiValidationError["rule"]][] = [
        ["[[Missing title]]", "broken link"],
        ["[[Incomplete", "malformed link"],
        ["invalid\0text", "invalid text"],
        ["x".repeat(2501), "content length"],
    ];
    for (const [content, rule] of cases) {
        assert.throws(() => stageChanges(base, [{kind: "put", title: "Submitted title", content}]), (error: unknown) => {
            assert.ok(error instanceof WikiValidationError);
            assert.equal(error.rule, rule);
            return true;
        });
    }
});

test("bad references or size violations never partially publish edits or checkpoints", t => {
    const store = fixture(t).open();
    store.publish(0, [
        {kind: "put", title: "A", content: "ok"},
        {kind: "put", title: "B", content: "[[A]]".repeat(500)},
        {kind: "landing", content: "[[A]]"},
    ]);
    const base = store.snapshot();
    const {id} = base.pages[0];
    const invalid: [Change, RegExp][] = [
        [{kind: "put", title: "A", content: "duplicate"}, /Duplicate/],
        [{kind: "put", id: "missing", title: "New", content: ""}, /Unknown/],
        [{kind: "delete", id: "missing"}, /Unknown/],
        [{kind: "delete", id}, /Broken link/],
        [{kind: "landing", content: "[[missing]]"}, /Broken link/],
        [{kind: "put", title: "C", content: "[[missing]]"}, /Broken link/],
        [{kind: "put", title: "C", content: "[[A"}, /Malformed/],
        [{kind: "put", title: " ", content: "bad title"}, /title/],
        [{kind: "put", title: "x".repeat(101), content: ""}, /100/],
        [{kind: "put", title: "C", content: "x".repeat(2501)}, /2500/],
        [{kind: "put", id, title: "Longer", content: "ok"}, /2500/],
        [{kind: "landing", content: "x".repeat(5001)}, /5000/],
    ];
    for (const [change, error] of invalid) {
        assert.throws(() => store.publish(base.revision, [{kind: "put", title: "Other", content: ""}, change], [source]), error);
        assert.deepEqual(store.snapshot(), base);
        assert.equal(store.processed(source), false);
    }
    store.publish(base.revision, [{kind: "delete", id}, {kind: "delete", id: base.pages[1].id}, {kind: "landing", content: ""}]);
    assert.deepEqual(store.snapshot().pages, []);
});

test("aggregate content and page count limits include titles and landing text", t => {
    const store = fixture(t).open();
    const pages = Array.from({length: 500}, (_, i): Change => ({kind: "put", title: String(i).padStart(3, "0"), content: "x".repeat(997)}));
    store.publish(0, pages);
    const full = store.snapshot();
    assert.equal(full.pages.length, 500);
    assert.throws(() => store.publish(full.revision, [{kind: "landing", content: "x"}]), /500000/);
    assert.throws(() => store.publish(full.revision, [{kind: "put", title: "overflow", content: "🌕"}]), (error: unknown) => {
        assert.ok(error instanceof WikiValidationError);
        assert.equal(error.rule, "page count");
        assert.match(error.message, /501\/500 pages.*500009\/500000 characters/);
        assert.deepEqual(error.projected, {
            pages: {used: 501, limit: 500, remaining: 0, overBy: 1},
            characters: {used: 500009, limit: 500000, remaining: 0, overBy: 9},
        });
        return true;
    });
    assert.deepEqual(store.snapshot(), full);
});

test("pinned lookup references survive rename and deletion but never accept unpublished revisions", t => {
    const store = fixture(t).open();
    store.publish(0, [{kind: "put", title: "A", content: "old"}, {kind: "put", title: "B", content: ""}]);
    const pinned = store.snapshot();
    const [a, b] = pinned.pages.map(({id, revision}) => ({id, revision}));
    store.publish(pinned.revision, [{kind: "put", id: a.id, title: "New", content: "updated"}, {kind: "delete", id: b.id}]);
    const answer: Lookup = {...lookup, outcome: "answered", fetched: [b, a], cited: [a]};
    store.recordLookup({...answer, fetched: [b, a, b]});
    assert.throws(() => store.recordLookup({...lookup, callId: "bogus", fetched: [{...a, revision: 99}]}), /FOREIGN KEY/);
    assert.throws(() => store.recordLookup({...answer, cited: [{...a, revision: 2}]}), /citation/);
    assert.deepEqual(store.recentLookups(10), [answer]);
    store.publish(store.snapshot().revision, [{kind: "put", title: "B", content: "different"}]);
    assert.notEqual(store.snapshot().pages[1].id, b.id);
    assert.deepEqual(store.recentLookups(10), [answer]);
});

test("lookup history keeps full purposes and all references, newest first including tied times", t => {
    const store = fixture(t).open();
    store.publish(0, [{kind: "put", title: "A", content: ""}]);
    const before = store.snapshot();
    const {id, revision} = before.pages[0];
    store.db.transaction(() => {
        store.recordLookup({...lookup, callId: "first", fetched: [{id, revision}]});
        for (let i = 1; i <= 500; i++) store.recordLookup({...lookup, callId: String(i), purpose: "x".repeat(600)});
        store.recordLookup({...lookup, sessionId: "other", callId: "older", time: 1});
    }).immediate();
    assert.deepEqual(store.recentLookups(0), []);
    assert.deepEqual(store.recentLookups(2).map(row => row.callId), ["500", "499"]);
    const retained = store.recentLookups(999);
    assert.equal(retained.length, 502);
    assert.equal(retained.at(-1)?.callId, "older");
    assert.equal(retained[0].purpose, "x".repeat(600));
    const session = store.lookupsForSession(lookup.sessionId);
    assert.deepEqual(session, retained.slice(0, -1));
    assert.deepEqual(session.at(-1)?.fetched, [{id, revision}]);
    assert.deepEqual(store.snapshot(), before);
});
