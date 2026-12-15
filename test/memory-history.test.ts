import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {
    appendFileSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager} from "@earendil-works/pi-coding-agent";
import {discoverHistory, HistoryUnavailable, readHistorySession, type HistorySession} from "../src/memory/MemoryHistory.js";
import {MemoryStore} from "../src/memory/MemoryStore.js";
import {CHILD_SESSION_DIRECTORY} from "../src/sessions/ChildSessionStorage.js";
import {recordChildSessionIdentity, SessionKind} from "../src/sessions/SessionIdentity.js";

function fixture(t: TestContext) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pilot-memory-history-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
    const custom = path.join(root, "custom");
    mkdirSync(custom);
    const store = new MemoryStore(path.join(root, "wiki"));
    t.after(() => {
        store.close();
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(root, {recursive: true, force: true});
    });
    const discover = (dirs = [custom], signal = new AbortController().signal) => discoverHistory(store, dirs, signal);
    const read = (saved: HistorySession, signal = new AbortController().signal) => readHistorySession(store, saved, signal);
    const session = (id: string, dir = custom) => SessionManager.create(root, dir, {id});
    return {root, custom, store, discover, read, session};
}

function cachedIds(store: MemoryStore) {
    return store.db.prepare("SELECT sessionId FROM memory_history_cache ORDER BY sessionId").pluck().all();
}

function user(manager: SessionManager, content: string) {
    return manager.appendMessage({role: "user", timestamp: 1, content});
}

function message(id: string, parentId: string | null, role: string, content: unknown) {
    return {type: "message", id, parentId, message: {role, content}};
}

function jsonl(...rows: unknown[]) {
    return rows.map(row => JSON.stringify(row) + "\n").join("");
}

test("inventories default projects and known directories oldest first without retaining dialogue or descending", async t => {
    const {root, custom, store, discover, session} = fixture(t);
    const first = SessionManager.create(root, undefined, {id: "first"});
    user(first, "unique private content");
    user(SessionManager.create(path.join(root, "elsewhere"), undefined, {id: "second"}), "another project");
    for (const [id, year] of [["aaa", 2002], ["zzz", 2001]] as const) {
        writeFileSync(path.join(custom, `${id}.jsonl`), jsonl({type: "session", id, timestamp: `${year}-01-01T00:00:00Z`},
            message("u", null, "user", "unique private content")));
    }
    user(SessionManager.inMemory(root, {id: "ephemeral"}), "hidden");
    const children = path.join(custom, CHILD_SESSION_DIRECTORY);
    user(session("reserved", children), "hidden");
    user(session("outside", path.join(custom, "nested")), "hidden");
    const dirs = [custom, first.getSessionDir(), path.join(custom, "."), children, path.join(root, "missing")];
    const result = await discover(dirs);
    assert.deepEqual(result.sessions.map(s => s.sessionId), ["zzz", "aaa", "first", "second"]);
    assert.equal("excluded" in result, false);
    assert.equal(result.skipped, 0);
    assert.doesNotMatch(JSON.stringify(result), /unique private content/);
    assert.doesNotMatch(JSON.stringify(store.db.prepare("SELECT * FROM memory_history_cache").all()), /unique private content/);
    assert.deepEqual(await discover(dirs), result);
});

test("ignores symlinked transcripts and de-duplicates physical aliases", async t => {
    const {root, custom, discover, session} = fixture(t);
    const main = session("main");
    user(main, "only once");
    const other = session("outside", path.join(root, "elsewhere"));
    user(other, "hidden");
    const alias = path.join(root, "alias");
    try {
        symlinkSync(other.getSessionFile()!, path.join(custom, "link.jsonl"));
        symlinkSync(custom, alias, "dir");
        linkSync(main.getSessionFile()!, path.join(custom, "hardlink.jsonl"));
    } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || !["EPERM", "ENOTSUP", "ENOSYS"].includes(String(error.code))) throw error;
        t.skip(`Links unavailable in this environment (${error.code})`);
        return;
    }
    const result = await discover([custom, alias]);
    assert.deepEqual(result.sessions.map(s => s.sessionId), ["main"]);
});

test("same-named copies across directories share one cache row until their histories diverge", async t => {
    const {root, custom, store, discover, session} = fixture(t);
    const main = session("main");
    user(main, "only once");
    const other = path.join(root, "other");
    mkdirSync(other);
    const copy = path.join(other, path.basename(main.getSessionFile()!));
    copyFileSync(main.getSessionFile()!, copy);
    assert.deepEqual((await discover([custom, other])).sessions.map(s => s.sessionId), ["main"]);
    assert.deepEqual(cachedIds(store), ["main"]);
    appendFileSync(copy, jsonl(message("extra", null, "user", "divergent")));
    const ambiguous = await discover([custom, other]);
    assert.equal(ambiguous.skipped, 1);
    assert.equal(ambiguous.sessions.length, 0);
    assert.deepEqual(cachedIds(store), []);
    writeFileSync(copy, jsonl({type: "session", id: "distinct"}, message("u", null, "user", "different header")));
    assert.deepEqual((await discover([custom, other])).sessions.map(s => s.sessionId).sort(), ["distinct", "main"]);
    assert.deepEqual(cachedIds(store), ["distinct", "main"]);
});

test("native child filenames are discarded before stat or open, even with invalid headers", async t => {
    const {store, discover, session} = fixture(t);
    const children = ["subagent-legacy", "policy-approver-legacy"].map(id => {
        const file = session(id).getSessionFile()!;
        writeFileSync(file, "not a session");
        return path.basename(file);
    });
    const calls = [
        t.mock.method(fsPromises, "lstat"), t.mock.method(fsPromises, "stat"), t.mock.method(fsPromises, "open"),
    ];
    syncBuiltinESMExports();
    t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
    });
    const result = await discover();
    for (const method of calls) {
        for (const call of method.mock.calls) {
            const name = path.basename(String(call.arguments[0]));
            assert.ok(!children.includes(name), `unexpected filesystem access to ${name}`);
        }
    }
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.sessions, []);
    assert.deepEqual(cachedIds(store), []);
});

test("ordinary filenames still require header and marker checks; conflicts and forks stay distinct", async t => {
    const {root, custom, store, discover, session} = fixture(t);
    for (const id of ["subagent-legacy", "policy-approver-legacy"]) {
        writeFileSync(path.join(custom, `renamed-${id}.jsonl`), jsonl({type: "session", id}) + "invalid tail");
    }
    const unbound = session("old-id");
    user(unbound, "hidden");
    unbound.appendCustomEntry("pilot.subagent", {parentAgentIdentifier: "parent"});
    const named = session("old-name");
    named.appendSessionInfo("Subagent: worker");
    user(named, "hidden");
    for (const kind of [SessionKind.PolicyApprover, SessionKind.Subagent] as const) {
        const child = session(kind);
        user(child, "hidden");
        recordChildSessionIdentity(child, {parentAgentIdentifier: "parent", kind});
        appendFileSync(child.getSessionFile()!, "invalid tail");
    }
    const conflict = session("conflict");
    user(conflict, "not eligible");
    conflict.appendCustomEntry("pilot.archive", {version: 1, sessionId: "conflict", rootSessionId: "conflict", kind: "main"});
    recordChildSessionIdentity(conflict, {parentAgentIdentifier: "parent"});
    const fork = SessionManager.create(root, custom, {id: "fork", parentSession: conflict.getSessionFile()});
    fork.appendCustomEntry("pilot.subagent", {version: 1, sessionId: "original", parentAgentIdentifier: "parent", kind: "subagent"});
    user(fork, "a native fork");
    writeFileSync(path.join(custom, "subagent-deceptive.jsonl"), jsonl({type: "session", id: "ordinary"},
        message("u", null, "user", "not a child")));
    const result = await discover();
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.sessions.map(s => s.sessionId).sort(), ["fork", "ordinary"]);
    assert.deepEqual(await discover(), result);
    assert.deepEqual(cachedIds(store), ["fork", "ordinary"]);
    assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM memory_history_cache").all()).includes(path.basename(root)));
});

test("a later child marker evicts a previously unmarked session without checkpointing it", async t => {
    const {store, discover, session, read} = fixture(t);
    const manager = session("initially-unmarked");
    user(manager, "must not be learned");
    const [first] = (await discover()).sessions;
    const [entry] = await read(first);
    assert.deepEqual(cachedIds(store), [manager.getSessionId()]);
    recordChildSessionIdentity(manager, {parentAgentIdentifier: "parent"});
    assert.deepEqual((await discover()).sessions, []);
    assert.deepEqual(cachedIds(store), []);
    assert.equal(store.processed(entry.source), false);
    await assert.rejects(read(first), HistoryUnavailable);
});

test("discovery rebuilds the legacy path cache without losing wiki pages or checkpoints", async t => {
    const {root, store, discover, read, session} = fixture(t);
    const main = session("resumed");
    user(main, "learned");
    const [saved] = (await discover()).sessions;
    const [entry] = await read(saved);
    store.publish(0, [{kind: "put", title: "Decision", content: "Keep this"}], [entry.source]);
    const wiki = store.snapshot();
    store.db.exec(`DROP TABLE memory_history_cache;
        CREATE TABLE memory_history_cache(file TEXT PRIMARY KEY,stamp TEXT NOT NULL,remaining TEXT NOT NULL) WITHOUT ROWID`);
    store.db.prepare("INSERT INTO memory_history_cache VALUES (?,?,?)").run(saved.file, saved.stamp, "null");
    const reopened = new MemoryStore(path.join(root, "wiki"));
    try {
        assert.equal(reopened.db.prepare("SELECT file FROM memory_history_cache").pluck().get(), saved.file);
    } finally {
        reopened.close();
    }
    assert.equal((await discover()).unchanged, 1);
    const columns = store.db.prepare("PRAGMA table_info(memory_history_cache)").all() as {name: string; pk: number}[];
    assert.deepEqual(columns.filter(c => c.pk).map(c => c.name), ["sessionId"]);
    assert.ok(!columns.some(c => c.name === "file"));
    assert.deepEqual(cachedIds(store), ["resumed"]);
    assert.deepEqual(store.snapshot(), wiki);
    assert.ok(store.processed(entry.source));
    user(main, "new");
    const [resumed] = (await discover()).sessions;
    assert.deepEqual((await read(resumed)).map(e => e.processed), [true, false]);
    assert.deepEqual(cachedIds(store), ["resumed"]);
});

test("native forks reuse verified parent checkpoints, never just a matching entry ID", async t => {
    const {root, custom, store, session, discover, read} = fixture(t);
    const main = session("original");
    user(main, "Inherited");
    const fork = SessionManager.forkFrom(main.getSessionFile()!, root, custom, {id: "fork"});
    user(fork, "New decision");
    const {sessions} = await discover();
    assert.deepEqual((await discover()).sessions, sessions);
    const parent = sessions.find(s => s.sessionId === "original")!;
    const child = sessions.find(s => s.sessionId === "fork")!;
    assert.deepEqual((await read(child)).map(e => e.processed), [false, false]);
    store.publish(0, [], (await read(parent)).map(e => e.source));
    assert.deepEqual((await read(child)).map(e => e.processed), [true, false]);
    writeFileSync(child.file, readFileSync(child.file, "utf8").replace("Inherited", "Different"));
    const changed = (await discover()).sessions[0];
    assert.deepEqual((await read(changed)).map(e => e.processed), [false, false]);
});

test("a correction keeps processed dialogue and branch ancestry, not reasoning, tools, images or summaries", async t => {
    const {custom, store, discover, read} = fixture(t);
    const file = path.join(custom, "tree.jsonl");
    writeFileSync(file, jsonl(
        {type: "session", id: "tree", version: 3, cwd: "/project"},
        message("s", null, "system", "hidden system"),
        message("u", "s", "user", [{type: "text", text: "choose"}, {type: "image", data: "hidden image"}]),
        message("a", "u", "assistant", [{type: "thinking", thinking: "hidden thought"},
            {type: "text", text: "option A", textSignature: "hidden signature"}, {type: "toolCall", arguments: {a: "hidden call"}}]),
    ));
    const [initial] = (await discover()).sessions;
    const before = await read(initial);
    store.publish(store.snapshot().revision, [], before.map(e => e.source));
    assert.deepEqual(await read(initial), []);
    assert.equal((await discover()).unchanged, 1);
    appendFileSync(file, jsonl(
        message("t", "u", "toolResult", [{type: "text", text: "hidden result"}]),
        {type: "branch_summary", id: "b", parentId: "t", fromId: "a", summary: "hidden summary"},
        message("v", "b", "user", "actually option B"),
    ));
    const entries = await read((await discover()).sessions[0]);
    assert.deepEqual(entries.map(e => [e.source.entryId, e.processed]), [["u", true], ["a", true], ["v", false]]);
    assert.doesNotMatch(JSON.stringify(entries), /hidden/);
    assert.match(entries[1].text, /alternate.*assistant.*parent=u.*\/project\noption A/);
    assert.match(entries[2].text, /active.*user.*parent=u.*\/project\nactually option B/);
});

test("read-only legacy scans detect edits, reject incomplete tails and never checkpoint during discovery", async t => {
    const {custom, store, discover, read} = fixture(t);
    const file = path.join(custom, "old.jsonl");
    const row = (content: string) => jsonl({type: "message", message: {role: "user", content}});
    const initial = '{"type":"session","id":"legacy","version":1}\n' + row("old") + row("keep");
    writeFileSync(file, initial);
    const [session] = (await discover()).sessions;
    const first = await read(session);
    assert.deepEqual(await read((await discover()).sessions[0]), first);
    assert.equal(readFileSync(file, "utf8"), initial);
    store.publish(store.snapshot().revision, [], first.map(e => e.source));
    writeFileSync(file, initial.replace("old", "new"));
    await assert.rejects(read(session), HistoryUnavailable);
    const changed = await read((await discover()).sessions[0]);
    assert.deepEqual(changed.map(e => e.processed), [false, true]);
    assert.equal(changed[0].source.entryId, first[0].source.entryId);
    assert.notEqual(changed[0].source.fingerprint, first[0].source.fingerprint);
    appendFileSync(file, row("resume").slice(0, -2));
    const broken = await discover();
    assert.equal(broken.skipped, 1);
    assert.equal(broken.sessions.length, 0);
    appendFileSync(file, "}\n");
    assert.deepEqual((await read((await discover()).sessions[0])).map(e => e.processed), [false, true, false]);
});

test("an observed prefix survives usage appends but not a rewritten prefix, truncation or deletion", async t => {
    const {store, session, discover, read} = fixture(t);
    const manager = session("active");
    user(manager, "before");
    const [observed] = (await discover()).sessions;
    manager.appendUsage("memory", "offline", "fixture", {input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}});
    const entries = await read(observed);
    assert.equal(entries.length, 1);
    assert.match(entries[0].text, /before$/);
    user(manager, "after");
    await assert.rejects(read(observed), HistoryUnavailable);
    store.publish(store.snapshot().revision, [], [entries[0].source]);
    const [next] = (await discover()).sessions;
    assert.deepEqual((await read(next)).map(e => e.processed), [true, false]);
    assert.deepEqual(cachedIds(store), ["active"]);
    recordChildSessionIdentity(manager, {parentAgentIdentifier: "parent"});
    await assert.rejects(read(next), HistoryUnavailable);
    assert.deepEqual((await discover()).sessions, []);
    assert.deepEqual(cachedIds(store), []);
    truncateSync(next.file, next.size);
    writeFileSync(next.file, readFileSync(next.file, "utf8").replace("before", "edited"));
    await assert.rejects(read(next), HistoryUnavailable);
    truncateSync(next.file, 10);
    await assert.rejects(read(next), HistoryUnavailable);
    rmSync(next.file);
    await assert.rejects(read(next), HistoryUnavailable);
});

test("complete old slices count as processed; partial coverage replays the entire entry, including surrogate boundaries", async t => {
    const {custom, store, discover, read} = fixture(t);
    const text = "x".repeat(8191) + "🧭" + "y".repeat(8190) + "last";
    const file = path.join(custom, "long.jsonl");
    writeFileSync(file, jsonl({type: "session", id: "long"}, message("one", null, "user", text)));
    const legacy = [0, 8191, 16383].map((start, i, offsets) => ({sessionId: "long", entryId: "one",
        fingerprint: createHash("sha256").update(JSON.stringify(["user", "parent=root", start, text.slice(start, offsets[i + 1])])).digest("hex")}));
    store.publish(store.snapshot().revision, [], [legacy[0], legacy[2]]);
    const [pending] = (await discover()).sessions;
    const entries = await read(pending);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text.split("\n")[1], text);
    assert.equal(entries[0].processed, false);
    store.publish(store.snapshot().revision, [], [legacy[1]]);
    assert.deepEqual(await read(pending), []);
    assert.equal((await discover()).unchanged, 1);
    appendFileSync(file, jsonl(message("two", "one", "user", "correction")));
    assert.deepEqual((await read((await discover()).sessions[0])).map(e => e.processed), [true, false]);
});

test("whole sessions cross the former entry, character and read buffer boundaries without fragmentation", async t => {
    const {store, session, discover, read} = fixture(t);
    const manager = session("large");
    const content = "a🧭".repeat(25_000) + "after the boundary";
    user(manager, content);
    for (let n = 0; n < 150; n++) user(manager, `entry ${n}`);
    const entries = await read((await discover()).sessions[0]);
    assert.equal(entries.length, 151);
    assert.equal(entries[0].text.split("\n")[1], content);
    assert.match(entries[150].text, /entry 149$/);
    store.publish(store.snapshot().revision, [], entries.map(e => e.source));
    assert.equal((await discover()).unchanged, 1);
});

test("unsafe record size is reported and leaves earlier dialogue pending", async t => {
    const {session, discover, read, custom, store} = fixture(t);
    const manager = session("oversize");
    user(manager, "not checkpointed");
    const [normal] = (await discover()).sessions;
    truncateSync(normal.file, normal.size + 32 * 1024 * 1024 + 1);
    const progress: string[] = [];
    const result = await discoverHistory(store, [custom], new AbortController().signal, text => progress.push(text));
    assert.equal(result.sessions.length, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.oversized, 1);
    assert.match(progress.join(" "), /too large/);
    truncateSync(normal.file, normal.size);
    assert.equal((await read((await discover()).sessions[0]))[0].processed, false);
});

test("aborting discovery or an individual read propagates the reason and leaves evidence retryable", async t => {
    const {session, discover, read, store, custom} = fixture(t);
    const saved = session("cancel");
    user(saved, "one");
    user(saved, "two");
    const reason = new Error("stop history");
    await assert.rejects(discover([custom], AbortSignal.abort(reason)), reason);
    const controller = new AbortController();
    const mock = t.mock.method(store, "processed", () => { controller.abort(reason); return false; });
    await assert.rejects(discover([custom], controller.signal), reason);
    mock.mock.restore();
    const [pending] = (await discover()).sessions;
    const retry = new AbortController();
    const reading = t.mock.method(store, "processed", () => { retry.abort(reason); return false; });
    await assert.rejects(read(pending, retry.signal), reason);
    reading.mock.restore();
    assert.deepEqual((await read(pending)).map(e => e.processed), [false, false]);
});
