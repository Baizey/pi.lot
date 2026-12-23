import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager, type ExtensionContext} from "@earendil-works/pi-coding-agent";
import {DreamSubmissionFailure} from "../src/memory/DreamAgent.js";
import {DreamEditor, DreamRejected} from "../src/memory/DreamEditor.js";
import {InvalidMemorySubmission, MemoryAgentTimeout, SessionTooLarge} from "../src/memory/MemoryAgent.js";
import {MemoryRuntime, type DreamRun, type DreamStatus} from "../src/memory/MemoryRuntime.js";
import type {Change} from "../src/memory/MemoryStore.js";

function fixture(t: TestContext) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pilot-dream-"));
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
    t.after(() => {
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
        rmSync(root, {force: true, recursive: true});
    });
    const directory = path.join(root, "memory");
    const sessions = path.join(root, "custom");
    const session = () => SessionManager.create(root, sessions);
    const first = session();
    const ctx = {sessionManager: first, modelRegistry: {getAvailable: () => [{provider: "fake", id: "dream"}]}} as unknown as ExtensionContext;
    const editor = new DreamEditor();
    t.mock.method(editor, "extract", async (...[, , entries]: Parameters<DreamEditor["extract"]>) => ({entries, observations: []}));
    const local = new MemoryRuntime(directory, undefined, editor);
    const updates: DreamStatus[] = [];
    const run: DreamRun = {settings: local.settings(), model: "fake/dream", report: (status) => updates.push(status)};
    const inspect = () => {
        const store = local.open();
        try { return store.snapshot(); } finally { store.close(); }
    };
    return {directory, ctx, first, session, editor, local, updates, run, inspect};
}

function say(session: SessionManager, content: string) {
    return session.appendMessage({role: "user", timestamp: 1, content});
}

test("legacy settings drop the lookup switch and turn cap while preserving model and reader choices", async t => {
    const {directory, ctx, local, run} = fixture(t);
    assert.deepEqual(run.settings, {model: "auto", thinking: "medium", readers: 4});
    local.save({...run.settings, thinking: "high"});
    const file = path.join(directory, "settings.json");
    writeFileSync(file, JSON.stringify({model: "auto", thinking: "medium", maxTurns: 8}));
    assert.deepEqual(local.settings(), run.settings);
    const pinned = {model: "provider/custom", thinking: "low", readers: 3};
    writeFileSync(file, JSON.stringify({...pinned, maxTurns: 2}));
    assert.deepEqual(local.settings(), pinned);
    local.save(local.settings());
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), pinned);
    writeFileSync(file, JSON.stringify({...pinned, unknown: true}));
    assert.throws(() => local.settings(), /Invalid memory settings/);
    for (const readers of [0, -1, 1.5, 9]) assert.throws(() => local.save({...run.settings, readers}), /Invalid/);
    local.save({...run.settings, readers: 1});
    assert.equal(local.settings().readers, 1);
    await assert.rejects(local.dream(ctx, run), /settings changed/);
    for (const model of ["", "provider/custom"]) {
        writeFileSync(file, JSON.stringify({enabled: false, model, thinking: "high", maxTurns: 32}));
        assert.deepEqual(local.settings(), {model: model || "auto", thinking: "high", readers: 4});
    }
    await assert.rejects(local.dream(ctx, run), /settings changed/);
    await assert.rejects(local.dream(ctx, {...run, settings: local.settings()}), /not resolved/);
});

test("one run covers every main session intact, pins the model and keeps provenance off the wiki", async t => {
    const {ctx, first, session, editor, local, updates, run, inspect} = fixture(t);
    const other = session();
    const entryId = say(first, "Beginning " + "x".repeat(40_000) + " end");
    for (let i = 0; i < 145; i++) say(other, "message " + i);
    const seen: string[] = [];
    const edit = t.mock.method(editor, "propose", async (...args: Parameters<DreamEditor["propose"]>): Promise<Change[]> => {
        const [, settings, , {entries}, , , onUsage] = args;
        assert.equal(settings.model, "fake/dream");
        assert.ok(!("maxTurns" in settings));
        assert.equal(new Set(entries.map(e => e.source.sessionId)).size, 1);
        const id = entries[0].source.sessionId;
        seen.push(id);
        onUsage({kind: "memory", model: "dream", provider: "fake", usage: {
            input: 5, output: 1, totalTokens: 6, cacheRead: 0, cacheWrite: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        }});
        if (id === other.getSessionId()) {
            assert.equal(entries.length, 145);
            return [];
        }
        assert.equal(entries.length, 1);
        assert.match(entries[0].text, /Beginning x{40000} end/);
        return [{kind: "put", title: "Project / Shutdown", content: "Finish uploads later.", sources: [entries[0].source]},
            {kind: "landing", content: "See [[Project / Shutdown]]"}];
    });
    const result = await local.dream(ctx, run);
    assert.equal(edit.mock.callCount(), 2);
    assert.deepEqual(new Set(seen), new Set([first.getSessionId(), other.getSessionId()]));
    assert.match(result, /2 sessions processed.*2 memory changes.*12 tokens/);
    assert.match(result, /Created: Project \/ Shutdown/);
    assert.ok(updates.some(s => s.completed === 1 && s.total === 2 && s.tokens === 12));
    assert.ok(updates.every(s => s.etaSeconds === undefined));
    const snapshot = inspect();
    assert.equal(snapshot.landing, "See [[Project / Shutdown]]");
    assert.equal(JSON.stringify([snapshot, result, local.history(), updates]).includes(first.getSessionId()), false);
    const store = local.open();
    try {
        const [source] = store.sources(snapshot.pages[0].id);
        assert.equal(source.entryId, entryId);
        assert.equal(source.sessionId, first.getSessionId());
        assert.ok(store.processed(source));
    } finally { store.close(); }
    assert.match(await local.dream(ctx, run), /0 sessions processed/);
    assert.equal(edit.mock.callCount(), 2, "no new evidence cannot trigger another model pass");
    assert.equal(local.history().length, 2);
});

test("background progress estimates remaining time from completed sessions, independently of the foreground turn", async t => {
    const {ctx, first, session, editor, local, run, updates} = fixture(t);
    for (const saved of [first, ...Array.from({length: 6}, session)]) say(saved, "A fact");
    const foreground = new AbortController();
    Object.defineProperty(ctx, "signal", {get: () => foreground.signal});
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.method(editor, "propose", async () => {
        foreground.abort();
        now += 30_000;
        return [];
    });
    assert.match(await local.dream(ctx, run), /7 sessions processed/);
    const estimates = updates.filter(s => s.phase === "Reading").map(s => s.etaSeconds);
    assert.deepEqual(estimates, [undefined, undefined, undefined, undefined, undefined, 60, 30]);
});

test("resumed evidence keeps its prior conversation and receives only its own lookup hints", async t => {
    const {ctx, first, editor, local, run} = fixture(t);
    say(first, "Old decision");
    const store = local.open();
    try {
        for (const id of [first.getSessionId(), "subagent-not-eligible"]) {
            for (let i = 0; i < 10; i++) {
                store.recordLookup({sessionId: id, callId: String(i), purpose: "history " + i,
                    fetched: [], cited: [], time: i, outcome: "unanswered"});
            }
        }
    } finally { store.close(); }
    const edit = t.mock.method(editor, "propose", async () => []);
    await local.dream(ctx, run);
    say(first, "Actually that decision changed");
    await local.dream(ctx, run);
    assert.equal(edit.mock.callCount(), 2);
    const [, , , reading, hints] = edit.mock.calls[1].arguments;
    assert.ok(reading && hints);
    const {entries} = reading;
    assert.deepEqual(entries.map(entry => entry.processed), [true, false]);
    assert.match(entries[0].text, /Old decision/);
    assert.match(entries[1].text, /decision changed/);
    assert.equal(hints.length, 10);
    assert.ok(hints.every(hint => hint.sessionId === first.getSessionId()));
});

test("a fork waits for its pending parent's checkpoint before extraction", async t => {
    const {ctx, first, editor, local, run} = fixture(t);
    say(first, "First decision");
    const fork = SessionManager.forkFrom(first.getSessionFile()!, first.getCwd(), first.getSessionDir(), {id: "zzz-fork"});
    say(fork, "Follow-up");
    const proposals: boolean[][] = [];
    t.mock.method(editor, "propose", async (...[, , , reading]: Parameters<DreamEditor["propose"]>) => {
        proposals.push(reading.entries.map(entry => entry.processed));
        return [];
    });
    await local.dream(ctx, run);
    assert.deepEqual(proposals, [[false], [true, false]]);
});

test("too-large and rejected sessions stay pending without blocking independent sessions", async t => {
    const {ctx, first, session, editor, local, run} = fixture(t);
    for (const saved of [first, session(), session()]) say(saved, "A fact");
    let calls = 0;
    t.mock.method(editor, "propose", async () => {
        if (++calls === 1) throw new SessionTooLarge();
        if (calls === 2) throw new DreamRejected("Not grounded");
        return [];
    });
    assert.match(await local.dream(ctx, run), /1 session processed.*1 too large.*1 rejected/);
    assert.match(await local.dream(ctx, run), /2 sessions processed/);
    assert.equal(calls, 5);
});

test("a correction during inference defers the whole session until the updated dialogue is read", async t => {
    const {ctx, first, editor, local, run, inspect} = fixture(t);
    say(first, "Choice A");
    let attempt = 0;
    t.mock.method(editor, "propose", async (...args: Parameters<DreamEditor["propose"]>): Promise<Change[]> => {
        if (++attempt === 1) say(first, "Correction: B");
        else assert.deepEqual(args[3].entries.map(e => e.processed), [false, false]);
        return [{kind: "put", title: "Decision", content: attempt === 1 ? "A" : "B"}];
    });
    assert.match(await local.dream(ctx, run), /1 skipped/);
    assert.equal(inspect().pages.length, 0);
    assert.doesNotMatch(JSON.stringify([local.history(), inspect()]), new RegExp(first.getSessionId()));
    assert.match(await local.dream(ctx, run), /1 session processed/);
    assert.equal(inspect().pages[0].content, "B");
});

test("live counts and history distinguish invalid edits from sessions that failed to produce a submission", async t => {
    const {directory, ctx, first, session, editor, local, run, updates} = fixture(t);
    for (const saved of [first, session(), session(), session(), session()]) say(saved, "A fact");
    const issues = [
        new DreamRejected("private", "edit validation"),
        new DreamRejected("private", "edit evidence"),
        new DreamSubmissionFailure("edit", new InvalidMemorySubmission("schema", "private")),
        new MemoryAgentTimeout("edit"),
    ];
    const logFile = path.join(directory, "..", "logs", "dream-errors.log");
    t.mock.method(editor, "propose", async () => {
        const issue = issues.shift();
        if (issue) throw issue;
        assert.match(readFileSync(logFile, "utf8"), /edit timeout/);
        return [];
    });
    const result = await local.dream(ctx, run);
    const counts = updates.filter(s => s.completed !== undefined).map(s => [s.rejected, s.failures]);
    assert.deepEqual(counts, [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]]);
    for (const report of [result, local.history()[0]]) {
        assert.match(report, /2 rejected \(1 edit validation, 1 edit evidence\).*2 failed \(1 edit schema, 1 edit timeout\)/);
        assert.doesNotMatch(report, /private/);
    }
    const log = readFileSync(logFile, "utf8");
    assert.doesNotMatch(log, /private/);
    assert.deepEqual(log.trim().split("\n").map(line => JSON.parse(line).reason), ["edit schema", "edit timeout"]);
    assert.match(await local.dream(ctx, run), /4 sessions processed/);
});

test("an unwritable log cannot turn a deferred failure into a stopped run", async t => {
    const {directory, ctx, first, session, editor, local, run} = fixture(t);
    writeFileSync(path.join(directory, "..", "logs"), "not a directory");
    for (const saved of [first, session()]) say(saved, "A fact");
    let attempt = 0;
    t.mock.method(editor, "propose", async () => {
        if (++attempt === 1) throw new MemoryAgentTimeout("edit");
        return [];
    });
    assert.match(await local.dream(ctx, run), /Finished.*1 session processed.*1 failed/);
});

test("repeated format failures stop spending, but rejections on their merits do not trip the guard", async t => {
    const {ctx, first, session, editor, local, run} = fixture(t);
    for (const saved of [first, ...Array.from({length: 5}, session)]) say(saved, "A fact");
    let mode = "protocol";
    t.mock.method(editor, "propose", async () => {
        if (mode === "protocol") throw new DreamSubmissionFailure("edit", new InvalidMemorySubmission("schema", "private"));
        if (mode === "validation") throw new DreamRejected("private", "edit validation");
        return [];
    });
    await assert.rejects(local.dream(ctx, run), /Five consecutive invalid.*edit schema.*\nStopped.*5 failed.*1 unfinished/);
    mode = "validation";
    const validation = await local.dream(ctx, run);
    assert.match(validation, /Finished.*6 rejected \(6 edit validation\)/);
    assert.doesNotMatch(validation, /failed/);
    mode = "publish";
    assert.match(await local.dream(ctx, run), /6 sessions processed/);
    assert.doesNotMatch(local.history().join(" "), /private/);
});

test("provider failure stops the run and preserves completed work for the next inventory", async t => {
    const {ctx, first, session, editor, local, run} = fixture(t);
    for (const saved of [first, session(), session()]) say(saved, "A fact");
    let calls = 0;
    t.mock.method(editor, "propose", async () => {
        if (++calls === 2) throw new Error("Provider unavailable");
        return [];
    });
    await assert.rejects(local.dream(ctx, run), /Provider unavailable\nStopped.*1 session processed.*2 unfinished/);
    assert.equal(calls, 2);
    assert.doesNotMatch(local.history()[0], /Provider unavailable/);
    assert.match(await local.dream(ctx, run), /2 sessions processed/);
    assert.equal(calls, 4);
});

test("cancellation retains completed sessions, discards the in-flight proposal and releases the writer lock", async t => {
    const {directory, ctx, first, session, editor, local, run, inspect} = fixture(t);
    say(first, "first");
    say(session(), "second");
    const second = new MemoryRuntime(directory, undefined, editor);
    const controller = new AbortController();
    let calls = 0;
    t.mock.method(editor, "propose", async (): Promise<Change[]> => {
        if (++calls === 2) {
            await assert.rejects(second.dream(ctx, run), /already running/);
            controller.abort();
        }
        return [{kind: "put", title: "Page " + calls, content: "Fact"}];
    });
    assert.match(await local.dream(ctx, {...run, signal: controller.signal}), /Cancelled.*1 session processed.*1 unfinished/);
    assert.deepEqual(inspect().pages.map(page => page.title), ["Page 1"]);
    assert.match(await second.dream(ctx, run), /1 session processed/);
    assert.deepEqual(inspect().pages.map(page => page.title), ["Page 1", "Page 3"]);
});
