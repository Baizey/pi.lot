import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {test, type TestContext} from "node:test";
import {applyChanges, MemoryStore, type Change, type Lookup, type Source} from "../src/memory/MemoryStore.js";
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

test("version 1 pages, source evidence and checkpoints survive the lookup migration and reopen; reject future versions", t => {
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
    assert.equal(store.db.prepare("PRAGMA user_version").pluck().get(), 2);
    assert.equal(store.processed(source), true);
    const ref = {id: "stable", revision: 3};
    const before = store.snapshot();
    assert.deepEqual(before, {revision: 9, landing: "[[Archive]]", pages: [{...ref, title: "Archive", content: "history", sources: [source]}]});
    const usage = {...lookup, fetched: [ref]};
    store.recordLookup(usage);
    f.close(store);
    const reopened = f.open();
    assert.deepEqual(reopened.snapshot(), before);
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
    const staged = applyChanges(empty, changes);
    assert.deepEqual(empty.pages, []);
    store.publish(0, changes, [source]);
    const before = store.snapshot();
    assert.deepEqual(before, staged);
    const [index, one, two, untouched] = before.pages;
    const rename: Change[] = [
        {kind: "put", id: one.id, title: "Two", content: one.content},
        {kind: "put", id: two.id, title: "One", content: two.content},
    ];
    const next = applyChanges(before, rename);
    assert.deepEqual(before, staged);
    assert.equal(next.landing, "[[Two]] and [[One]]");
    assert.deepEqual(next.pages, [
        {...index, revision: 2, content: "[[Two]] [[One]] [[Two]]"},
        {...one, title: "Two", revision: 2, content: "self: [[Two]]"},
        {...two, title: "One", revision: 2}, untouched,
    ]);
    store.publish(before.revision, rename);
    assert.deepEqual(store.snapshot(), next);
    store.publish(next.revision, [{kind: "put", id: one.id, title: "Two", content: next.pages[1].content, sources: []}]);
    assert.deepEqual(store.snapshot().pages[1], {...next.pages[1], revision: 3, sources: []});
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
        assert.deepEqual(reader.snapshot(), base);
        assert.equal(reader.processed(source), false);
        throw new Error("interrupted before commit");
    }).immediate(), /interrupted before commit/);
    assert.deepEqual(writer.snapshot(), base);
    assert.equal(writer.processed(source), false);
    writer.publish(base.revision, changes, [source]);
    const changed = {...source, fingerprint: "changed"};
    assert.throws(() => reader.publish(base.revision, [{kind: "landing", content: "stale"}], [changed]), /Stale/);
    assert.deepEqual(reader.snapshot(), applyChanges(base, changes));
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
    assert.equal(reopened.processed(source), true, "different slices of one entry retain independent checkpoints");
    assert.deepEqual(reopened.snapshot().pages, []);
});

test("bad references or size violations never partially publish edits or checkpoints", t => {
    const store = fixture(t).open();
    store.publish(0, [
        {kind: "put", title: "A", content: "ok"},
        {kind: "put", title: "B", content: "[[A]]".repeat(400)},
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
        [{kind: "put", title: "C", content: "x".repeat(2001)}, /2000/],
        [{kind: "put", id, title: "Longer", content: "ok"}, /2000/],
        [{kind: "landing", content: "x".repeat(4001)}, /4000/],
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
    assert.throws(() => store.publish(full.revision, [{kind: "put", title: "overflow", content: ""}]), /500 pages/);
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

test("lookup retention bounds purpose and history independently, newest first including tied times", t => {
    const store = fixture(t).open();
    store.publish(0, [{kind: "put", title: "A", content: ""}]);
    const before = store.snapshot();
    const {id, revision} = before.pages[0];
    store.db.transaction(() => {
        store.recordLookup({...lookup, callId: "first", fetched: [{id, revision}]});
        for (let i = 1; i <= 500; i++) store.recordLookup({...lookup, callId: String(i), purpose: "x".repeat(600)});
        store.recordLookup({...lookup, callId: "older", time: 1});
    }).immediate();
    assert.deepEqual(store.recentLookups(0), []);
    assert.deepEqual(store.recentLookups(2).map(row => row.callId), ["500", "499"]);
    const retained = store.recentLookups(999);
    assert.equal(retained.length, 500);
    assert.equal(retained.at(-1)?.callId, "1");
    assert.equal(retained[0].purpose, "x".repeat(500));
    assert.equal(store.db.prepare("SELECT count(*) FROM memory_lookups").pluck().get(), 500);
    assert.equal(store.db.prepare("SELECT count(*) FROM memory_lookup_pages").pluck().get(), 0);
    assert.deepEqual(store.snapshot(), before);
});
